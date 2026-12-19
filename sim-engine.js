/* Cyberpunk TCG simulator engine: PunkSim cyber-sim-engine by orzdk, MIT.
MIT License

Copyright (c) 2026 orzdk

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Fork patch: up-to targets always expose player choice. */
(function(root){
'use strict';
var modules={}, cache={};
function define(name, fn){ modules[name]=fn; }
function resolve(from, req){
  if(req[0]!=='.') throw new Error('external require '+req);
  var parts=from.split('/').slice(0,-1);
  req.split('/').forEach(function(x){ if(x==='..') parts.pop(); else if(x!=='.') parts.push(x); });
  var base=parts.join('/');
  var cands=[base, base+'.js', base+'.json', base+'/index.js'];
  for(var i=0;i<cands.length;i++) if(modules[cands[i]]) return cands[i];
  throw new Error('module not found '+req+' from '+from);
}
function load(name){
  if(cache[name]) return cache[name].exports;
  var m={exports:{}}; cache[name]=m;
  modules[name](m, m.exports, function(req){ return load(resolve(name,req)); });
  return m.exports;
}
define("lib/board.js", function(module, exports, require){
'use strict';

const { DB } = require('./cards');

const act    = b => b[b.active_player];
const def    = b => b[b.active_player === 'p1' ? 'p2' : 'p1'];

const ended   = b       => ({ status: 'ended',   board: b, waitingFor: null });
const waiting = (b, wf) => (b.winner ? ended(b) : { status: 'waiting', board: b, waitingFor: wf });

function haltToWaiting(b, frameKind, haltedState, defaultOwner) {
  b.effect_stack.push({ kind: frameKind, halted_state: haltedState });
  const cn = haltedState.choice_needed;
  return waiting(b, {
    step: 'effect_choice',
    owner: cn?.chooser_pid || cn?.bind_pid || defaultOwner || b.active_player,
    choice_needed: cn,
  });
}

function availDice(p) {
  const nonD20 = p.zones.fixer.filter(d => d.sides !== 20).map(d => d.sides);
  if (nonD20.length) return nonD20;
  return p.zones.fixer.find(d => d.sides === 20) ? [20] : [];
}

function getCard(card_id) {
  const c = DB[card_id];
  if (!c) throw new Error(`Unknown card: ${card_id}`);
  return c;
}

module.exports = {
  act, def, waiting, ended, haltToWaiting,
  availDice,
  getCard,
};

});
define("lib/cards.js", function(module, exports, require){
'use strict';

const CARDS        = require('../data/cards.json');
const CARD_SCRIPTS = require('../data/card_scripts.json');

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const DB = {};
for (const c of CARDS) DB[c.number] = deepFreeze(c);
Object.freeze(DB);

const SCRIPTS = {};
for (const s of CARD_SCRIPTS) SCRIPTS[s.card_id] = deepFreeze(s);
Object.freeze(SCRIPTS);

Object.freeze(CARDS);
Object.freeze(CARD_SCRIPTS);

module.exports = { DB, SCRIPTS, CARDS, CARD_SCRIPTS };

});
define("lib/combat.js", function(module, exports, require){
'use strict';

const {
  act, def, waiting, ended, haltToWaiting,
  getCard,
} = require('./board');

const { attackableUnits, hasBlocker, canUnitAttack, legalAttackTargets } = require('./rules');
const { effectivePlayCost, consumeNextPlayDiscount } = require('./cost');
const { applyStaticPower, effectiveKeywords, legendCallCost } = require('./events');
const { resolveEffects } = require('./effects');
const { matchTrigger, evalCondition, evalExpr } = require('./eval');
const P = require('./primitives');
const { DB, SCRIPTS } = require('./cards');

function abilityEddieCost(ab, b, ctx) {
  const c = ab.cost?.eddies;
  if (c == null) return 0;
  return Math.max(0, typeof c === 'number' ? c : evalExpr(c, b, ctx));
}

function collectSpendOpportunities(b, playerPid, event, eventCtx) {
  const out = [];
  const assets = [];
  const p = b[playerPid];
  for (const u of p.zones.field) {
    assets.push({ pid: playerPid, ref: u, kind: 'unit' });
    for (const g of (u.equipped_gear || [])) assets.push({ pid: playerPid, ref: g, kind: 'gear', host_iid: u.iid, host: u });
  }
  for (const l of p.zones.legends) {
    if (l.face !== 'face_up') continue;
    assets.push({ pid: playerPid, ref: l, kind: 'legend' });
    for (const g of (l.equipped_gear || [])) assets.push({ pid: playerPid, ref: g, kind: 'gear', host_iid: l.iid, host: l });
  }

  for (const { pid, ref, kind, host_iid, host } of assets) {
    const spender = kind === 'gear' ? host : ref; 
    const script = SCRIPTS[ref.card_id];
    if (!script?.abilities) continue;
    for (let i = 0; i < script.abilities.length; i++) {

      const ab = script.abilities[i];
      if (ab.kind !== 'spend_activated' || !ab.trigger) continue;

      const quickReaction = event === 'OnCardAttacks' && ab.quick === true && playerPid !== b.active_player;
      if (ab.trigger.event !== event && !quickReaction) continue;
      const abEvent = ab.trigger.event;
      const ctx = {
        ...eventCtx, event: abEvent,
        self_pid: pid, self_iid: ref.iid, self_card_id: ref.card_id,
        bindings: {},
      };
      if (!matchTrigger(ab.trigger, abEvent, b, ctx)) continue;

      const rl = ab.trigger.rate_limit;
      const scopeId = P.rateLimitScopeId(ab.trigger, ref);

      if (rl === 'first_per_turn' && P.hasTriggered(b, pid, scopeId, abEvent)) continue;
      if (ab.condition && !evalCondition(ab.condition, b, ctx)) continue;
      if (ab.cost?.spend?.from_self && spender.state !== 'ready') continue;
      const eddieCost = abilityEddieCost(ab, b, ctx);
      if (eddieCost && P.readyPool(p, ref.iid) < eddieCost) continue;

      out.push({
        iid:        ref.iid,
        card_id:    ref.card_id,
        ability_idx: i,
        kind,
        host_iid:   host_iid || null,
        prompt:     ab.prompt || null,
      });

    }
  }
  return out;
}

function _interruptCastableIids(b, pid) {
  const p = b[pid];
  const avail = P.readyPool(p);
  return p.zones.hand
    .filter(ref => SCRIPTS[ref.card_id]?.quick === true &&
                   avail >= effectivePlayCost(b, pid, ref, DB[ref.card_id] || {}))
    .map(ref => ref.iid);
}

function _attackEventCtx(b) {
  const atk = b.current_attack;
  const attacker = atk ? b[b.active_player]?.zones.field.find(u => u.iid === atk.attacker_iid) : null;
  return {
    source_pid:     b.active_player,
    source_iid:     atk?.attacker_iid,
    source_card_id: attacker?.card_id,
    event_data:     { target: atk?.target },
  };
}

function attWaiting(b) {
  const attPid = b.active_player;
  const atk    = b.current_attack;

  // Quick cards react to a RIVAL attack only — the attacker's window exists
  // solely for spend abilities that trigger on their own attack.
  const eventCtx  = _attackEventCtx(b);
  const spendOpps = collectSpendOpportunities(b, attPid, 'OnCardAttacks', eventCtx);

  if (spendOpps.length === 0) {
    atk.step = 'defensive';
    return defWaiting(b);
  }

  atk.step = 'attacker_interrupt';
  return waiting(b, {
    step: 'attacker_interrupt_step',
    owner: attPid,
    attacker_iid: atk.attacker_iid,
    target: atk.target,
    interrupt_spendable_iids: spendOpps,
  });
}

function defWaiting(b) {
  const defPid = P.opponent(b.active_player);
  const defP   = b[defPid];
  const atk    = b.current_attack;
  const canCall = !defP.called_legend_defensive_this_turn &&
                  defP.zones.legends.some(l => l.face === 'face_down') &&
                  P.readyPool(defP) >= legendCallCost(b, defPid);

  const attU = b[b.active_player].zones.field.find(u => u.iid === atk.attacker_iid);
  atk.target.unblockable = !!attU &&
    effectiveKeywords(b, b.active_player, attU).includes('UNBLOCKABLE');
  const blockerIids = atk.target.unblockable ? [] : defP.zones.field
    .filter(u => u.state === 'ready' && hasBlocker(u, b, defPid))
    .map(u => u.iid);

  const eventCtx = _attackEventCtx(b);
  const interruptCastIids = _interruptCastableIids(b, defPid);
  const spendOpps         = collectSpendOpportunities(b, defPid, 'OnCardAttacks', eventCtx);

  return waiting(b, {
    step: 'defensive_step',
    owner: defPid,
    attacker_iid: atk.attacker_iid,
    target: atk.target,
    can_call_legend: canCall,
    blocker_iids: blockerIids,
    interrupt_castable_iids:  interruptCastIids,
    interrupt_spendable_iids: spendOpps,
  });
}

function mainWaiting(b) {
  const pid = b.active_player;
  const attackable = attackableUnits(b).map(u => u.iid);

  const attack_targets = {};
  for (const iid of attackable) {
    const u = act(b).zones.field.find(x => x.iid === iid);
    attack_targets[iid] = legalAttackTargets(b, u, pid);
  }
  const mustAttack = b[pid].zones.field
    .filter(u => u._must_attack_on === b.turn_number && attackable.includes(u.iid)
              && (attack_targets[u.iid].gigs || attack_targets[u.iid].unit_iids.length > 0))
    .map(u => u.iid);
  return waiting(b, {
    step: 'main_phase',
    owner: pid,
    spend_activatable_iids: collectSpendOpportunities(b, pid, 'Anytime', {}),
    attackable,
    attack_targets,
    must_attack_iids: mustAttack,
  });
}


const FIGHT_CHAIN = [
  { action: '_FightInit' },
  { action: '_FightDefeat', role: 'defender' },
  { action: '_FightDefeat', role: 'attacker' },
  { action: '_FightWin' },
  { action: '_EndAttack' },
];

function runChain(b, chain, owner) {
  const res = resolveEffects(chain, b, { bindings: {} });
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, owner);
  return afterChain(b);
}

function afterChain(b) {
  if (b.winner) return ended(b);
  const atk = b.current_attack;
  if (atk) {
    if (atk.step === 'declared' || atk.step === 'attacker_interrupt') return attWaiting(b);
    if (atk.step === 'defensive') return defWaiting(b);
  }
  return mainWaiting(b);
}

function declareAttack(b, attacker_iid, target) {
  const pid  = b.active_player;
  const p    = act(b);
  const oppP = def(b);

  const attacker = p.zones.field.find(u => u.iid === attacker_iid);
  if (!attacker || attacker.state !== 'ready') throw new Error('Invalid attacker');
  if (!canUnitAttack(attacker, b, pid))
    throw new Error('This unit cannot attack'); 

  delete attacker._must_attack_on;

  if (!target || (target.kind !== 'unit' && target.kind !== 'gigs'))
    throw new Error('Attack target must be a unit or the Gig area');
  target = target.kind === 'unit' ? { kind: 'unit', iid: target.iid } : { kind: 'gigs' };

  const legal = legalAttackTargets(b, attacker, pid);

  if (target.kind === 'unit') {
    const defUnit = oppP.zones.field.find(u => u.iid === target.iid);
    if (!defUnit) throw new Error('Target unit not on field');
    if (!legal.unit_iids.includes(target.iid))
      throw new Error(defUnit.state === 'ready'
        ? 'Can only attack spent units'
        : 'This unit can only attack the Gig area the turn it enters play');
  }

  if (target.kind === 'gigs') {
    if (!legal.gigs)
      throw new Error('This unit can only attack spent units the turn it enters play');
  }

  attacker.state = 'spent';
  // ATTACK_READY_UNITS is a one-shot grant ("the next time this Unit attacks
  // this turn") — the targets above were already resolved, so drop it now.
  if (attacker._temp_keywords?.length)
    attacker._temp_keywords = attacker._temp_keywords
      .filter(k => String(k).toUpperCase() !== 'ATTACK_READY_UNITS');
  b.current_attack = { attacker_iid, target, step: 'declared' };

  return runChain(b, [
    { action: '_FireSubEvent', event: 'OnSpent',
      sub_ctx: { source_pid: pid, source_iid: attacker_iid, source_card_id: attacker.card_id } },
    { action: '_FireSubEvent', event: 'OnCardAttacks',
      sub_ctx: { source_pid: pid, source_iid: attacker_iid, source_card_id: attacker.card_id,
                 event_data: { target } } },
  ], pid);
}

function handleAttackerInterrupt(b, input) {
  const attPid = b.active_player;

  if (!input) return attWaiting(b);

  switch (input.step) {
    case 'pass_attacker_interrupt': {
      b.current_attack.step = 'defensive';
      return defWaiting(b);
    }

    case 'activate_asset_spend':
      return resolveSpendActivated(b, input, attPid, {
        eventCtx: _attackEventCtx(b),
        window:   'OnCardAttacks',
      });

    default:
      throw new Error(`Unexpected attacker-interrupt input: ${input.step}`);
  }
}

function _findOwnedAsset(b, pid, iid) {
  const p = b[pid];
  for (const u of p.zones.field) {
    if (u.iid === iid) return { ref: u, kind: 'unit' };
    for (const g of (u.equipped_gear || [])) if (g.iid === iid) return { ref: g, kind: 'gear', host: u };
  }
  for (const l of p.zones.legends) {
    if (l.iid === iid) return { ref: l, kind: 'legend' };
    for (const g of (l.equipped_gear || [])) if (g.iid === iid) return { ref: g, kind: 'gear', host: l };
  }
  return null;
}

function resolveSpendActivated(b, input, casterPid, opts) {
  const iid        = input.iid;
  const abilityIdx = input.ability_idx;
  if (iid == null || abilityIdx == null) throw new Error('iid and ability_idx required');

  const found = _findOwnedAsset(b, casterPid, iid);
  if (!found) throw new Error('Asset not in play under your control');
  const { ref } = found;
  const spender = found.kind === 'gear' ? found.host : ref;   // a gear has no state: its ability's {Spend} cost is paid by the host

  const script = SCRIPTS[ref.card_id];
  const ab = script?.abilities?.[abilityIdx];
  if (!ab || ab.kind !== 'spend_activated' || !ab.trigger) {
    throw new Error('Not a spend-activated ability');
  }

  if (opts.window) {
    const baseOk  = ab.trigger.event === opts.window;
    const quickOk = !!opts.allowQuick && ab.quick === true && opts.window === 'OnCardAttacks';
    if (!baseOk && !quickOk) throw new Error('Ability not activatable in this window');
  }

  const eventCtx = opts.eventCtx || {};

  const ctx = {
    ...eventCtx, event: ab.trigger.event,
    self_pid: casterPid, self_iid: ref.iid, self_card_id: ref.card_id,
    bindings: {},
  };
  if (!matchTrigger(ab.trigger, ab.trigger.event, b, ctx)) {
    throw new Error('Spend-activated ability no longer applicable');
  }
  if (ab.condition && !evalCondition(ab.condition, b, ctx)) {
    throw new Error('Spend-activated condition no longer holds');
  }
  if (ab.cost?.spend?.from_self && spender.state !== 'ready') {
    throw new Error('Asset is already spent');
  }
  const eddieCost = abilityEddieCost(ab, b, ctx);
  if (eddieCost && P.readyPool(b[casterPid], ref.iid) < eddieCost) {
    throw new Error('Not enough eddies for ability');
  }

  const spentForCost = [];
  if (ab.cost?.spend?.from_self) { spender.state = 'spent'; spentForCost.push(spender); }
  if (eddieCost) spentForCost.push(...(P.spendEddies(b[casterPid], eddieCost, ref.iid) || []));

  const rl = ab.trigger.rate_limit;
  if (rl === 'first_per_turn') {
    const scopeId = P.rateLimitScopeId(ab.trigger, ref);
    P.markTriggered(b, casterPid, scopeId, ab.trigger.event);
  }

  const effectChain = [
    ...spentForCost.map(r => ({ action: '_FireSubEvent', event: 'OnSpent',
      sub_ctx: { source_pid: casterPid, source_iid: r.iid, source_card_id: r.card_id } })),
    ...(ab.effect || []),
  ];

  const res = resolveEffects(effectChain, b, ctx);
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, casterPid);
  return afterChain(b);
}

function playProgram(b, pid, ref, spentLegends) {
  b[pid]._played_program_this_turn = true;   // read by PlayedProgramThisTurn; cleared in clearTransients
  const cardScript = SCRIPTS[ref.card_id];
  const subCtx = { source_pid: pid, source_iid: ref.iid, source_card_id: ref.card_id };
  const ctx = {
    event: 'OnPlay',
    source_pid: pid, source_iid: ref.iid, source_card_id: ref.card_id,
    self_pid:   pid, self_iid:   ref.iid, self_card_id:   ref.card_id,
    bindings: {},
  };
  const chain = [
    ...spentLegends.map(r => ({
      action: '_FireSubEvent', event: 'OnSpent',
      sub_ctx: { source_pid: pid, source_iid: r.iid, source_card_id: r.card_id },
    })),
    ...(cardScript?.onPlay || []),
    { action: '_FireSubEvent', event: 'OnPlay',       sub_ctx: subCtx, opts: { skipSelf: true } },
    { action: '_FireSubEvent', event: 'OnCardPlayed', sub_ctx: subCtx },
    { action: '_PlaceInZone',  pid, ref: { iid: ref.iid, card_id: ref.card_id }, zone: 'trash' },
  ];
  const res = resolveEffects(chain, b, ctx);
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, pid);
  return null;
}

function _resolveInterruptCast(b, input, casterPid, casterP) {
  const cardIdx = casterP.zones.hand.findIndex(c => c.iid === input.iid);
  if (cardIdx === -1) throw new Error('Card not in hand');
  const ref        = casterP.zones.hand[cardIdx];
  const c          = getCard(ref.card_id);
  const cardScript = SCRIPTS[ref.card_id];
  if (cardScript?.quick !== true) throw new Error('Card cannot be played as a quick reaction');

  const effCost = effectivePlayCost(b, casterPid, ref, c);
  let spentLegends = [];
  if (effCost > 0) {
    spentLegends = P.spendEddies(casterP, effCost);
    if (!spentLegends) throw new Error('Not enough resources to play this Program');
  }
  consumeNextPlayDiscount(b, casterPid, c);

  casterP.zones.hand.splice(cardIdx, 1);

  const w = playProgram(b, casterPid, ref, spentLegends);
  if (w) return w;

  return afterChain(b);
}

function handleDefensive(b, input) {
  const opp  = P.opponent(b.active_player);
  const oppP = def(b);
  const atk  = b.current_attack;

  if (!input) {
    return defWaiting(b);
  }

  switch (input.step) {
    case 'call_legend_defensive': {
      if (oppP.called_legend_defensive_this_turn) throw new Error('Already called a legend defensively this turn');
      // Same cost as the main-phase action, so a LegendCallDiscount applies here too.
      const callCost = legendCallCost(b, opp);
      const spentLegends = callCost > 0 ? P.spendEddies(oppP, callCost) : [];
      if (!spentLegends) throw new Error(`Need ${callCost} eddie(s)`);
      const leg = oppP.zones.legends.find(l => l.iid === input.iid);
      if (!leg || leg.face === 'face_up') throw new Error('Invalid legend');
      leg.face = 'face_up';
      oppP.called_legend_defensive_this_turn = true;
      const legCtx = { source_pid: opp, source_iid: leg.iid, source_card_id: leg.card_id };

      return runChain(b, [
        ...spentLegends.map(r => ({ action: '_FireSubEvent', event: 'OnSpent',
          sub_ctx: { source_pid: opp, source_iid: r.iid, source_card_id: r.card_id } })),
        { action: '_FireSubEvent', event: 'OnCall', sub_ctx: legCtx },
        { action: '_FireSubEvent', event: 'OnFlip', sub_ctx: legCtx },
      ], opp);
    }

    case 'blocker': {
      const attU = act(b).zones.field.find(u => u.iid === atk.attacker_iid);
      if (attU && effectiveKeywords(b, b.active_player, attU).includes('UNBLOCKABLE'))
        throw new Error('Attacker cannot be blocked');
      const blocker = oppP.zones.field.find(u => u.iid === input.iid);
      if (!blocker || !hasBlocker(blocker, b, opp)) throw new Error('Not a BLOCKER unit');
      if (blocker.state !== 'ready') throw new Error('Blocker is not ready');
      // Spending the blocker is BLOCKER's cost, so it lands before OnBlock —
      // same order as declareAttack's OnSpent-then-OnCardAttacks.
      blocker.state   = 'spent';
      atk.blocker_iid = input.iid;
      atk.target      = { kind: 'unit', iid: input.iid };
      atk.step        = 'fight';
      return runChain(b, [
        { action: '_FireSubEvent', event: 'OnSpent',
          sub_ctx: { source_pid: opp, source_iid: blocker.iid, source_card_id: blocker.card_id } },
        { action: '_FireSubEvent', event: 'OnBlock',
          sub_ctx: { source_pid: opp, source_iid: blocker.iid, source_card_id: blocker.card_id } },
        ...FIGHT_CHAIN,
      ], opp);
    }

    case 'pass_defensive': {
      if (atk.target.kind === 'unit') {
        atk.step = 'fight';
        return runChain(b, [...FIGHT_CHAIN], b.active_player);
      }
      atk.step = 'steal';
      return runSteal(b);
    }

    case 'play_card_interrupt_cast':
      return _resolveInterruptCast(b, input, opp, oppP);

    case 'activate_asset_spend':
      return resolveSpendActivated(b, input, opp, {
        eventCtx:   _attackEventCtx(b),
        window:     'OnCardAttacks',
        allowQuick: true,
      });

    default:
      throw new Error(`Unexpected defensive input: ${input.step}`);
  }
}

function runSteal(b) {
  const pid  = b.active_player;
  const p    = act(b);
  const oppP = def(b);
  const atk  = b.current_attack;

  const attU = p.zones.field.find(u => u.iid === atk.attacker_iid);
  const pw   = attU ? applyStaticPower(b, pid, attU, { role: 'attacker', during_fight: false }) : 0;
  const mod  = attU?._steal_mod || 0;   
  const n    = pw <= 0 ? 0 : Math.max(0, 1 + Math.floor(pw / 10) + mod);

  // Steal limits (Chrome Fang / Westbrook Netrunner): each active entry
  // protecting the victim, whose attacker filter matches the raider's card def,
  // narrows the stealable pool. An empty pool means the steal takes nothing.
  const opp = P.opponent(pid);
  const { matchCard } = require('./filters');
  const limits = (b._steal_power_limits || []).filter(e =>
    e.protected_pid === opp && b.turn_number < e.until_turn &&
    matchCard(DB[attU?.card_id] || {}, e.attacker || null, b, null));
  let pool = oppP.zones.gigs;
  for (const e of limits)
    pool = pool.filter(g => e.forbid === 'below_power' ? g.value >= pw : g.value <= pw);
  const count = Math.min(n, pool.length);

  if (count === 0) {
    return startStealEvent(b, {
      source_pid: pid, source_iid: atk.attacker_iid, source_card_id: attU?.card_id,
      event_data: { stolen_gigs: [] },
    });
  }

  atk.step = 'choosing_gig';
  atk.steal_count = count;
  atk.steal_pool  = pool.map(g => g.iid);
  return waiting(b, {
    step: 'choose_gig_to_steal',
    owner: pid,
    available_iids: pool.map(g => g.iid),
    count,
  });
}

function startStealEvent(b, eventCtx) {
  return runChain(b, [
    { action: '_FireSubEvent', event: 'OnStealGigs', sub_ctx: eventCtx },
    { action: '_EndAttack', steal: true },
  ], b.active_player);
}

function handleStealChoice(b, input) {
  const pid  = b.active_player;
  const p    = act(b);
  const atk  = b.current_attack;
  const count = atk.steal_count;

  // Distinct gigs, each from the pool that was offered (steal limits narrow it).
  const chosenIids = [...new Set(input?.iids || [])].slice(0, count);
  if (chosenIids.length !== count)
    throw new Error(`Must choose exactly ${count} gig(s) to steal`);
  for (const iid of chosenIids)
    if (!(atk.steal_pool || []).includes(iid)) throw new Error(`Gig ${iid} not available to steal`);


  const attU = p.zones.field.find(u => u.iid === atk.attacker_iid);
  b._steal_pending = {
    pid, victim: P.opponent(pid),
    attacker_iid: atk.attacker_iid, attacker_card_id: attU?.card_id || null,
    taken: [],
  };
  return runChain(b, [
    ...chosenIids.map(iid => ({ action: '_MaybeStealGig', gig_iid: iid })),
    { action: '_FinishSteal' },
  ], pid);
}

module.exports = {
  mainWaiting,
  attWaiting,
  afterChain,
  declareAttack,
  handleDefensive,
  handleAttackerInterrupt,
  playProgram,
  handleStealChoice,
  collectSpendOpportunities,
  resolveSpendActivated,
};

});
define("lib/constants.js", function(module, exports, require){
'use strict';

const OPENING_HAND_SIZE        = 6;
const FIRST_READY_TURN         = 2;
const WIN_GIG_COUNT            = 7;
const DECK_MIN_CARDS           = 40;
const DECK_MAX_CARDS           = 50;
const LEGEND_COUNT             = 3;

module.exports = {
  OPENING_HAND_SIZE,
  FIRST_READY_TURN,
  WIN_GIG_COUNT,
  DECK_MIN_CARDS,
  DECK_MAX_CARDS,
  LEGEND_COUNT,
};

});
define("lib/cost.js", function(module, exports, require){
'use strict';

const { SCRIPTS } = require('./cards');
const { evalExpr, evalCondition } = require('./eval');
const { matchCard } = require('./filters');

function _discountApplies(b, pid, card) {
  const pd = b._next_play_discount;
  return !!(pd && pd.pid === pid && matchCard(card, pd.filter, b, { self_pid: pid, bindings: {} }));
}

function effectivePlayCost(b, pid, ref, card) {
  let base = card.cost || 0;
  const mod = SCRIPTS[ref.card_id]?.playCostModifier;
  if (mod) {
    const ctx = {
      self_pid: pid, self_iid: ref.iid, self_card_id: ref.card_id,
      bindings: {},
    };
    // Optional gate: when present and false, the whole modifier is skipped —
    // discount AND floor — so the card just costs its printed price
    // (We Gotta Live Together, Nocturne OP55 N1).
    if (!mod.condition || evalCondition(mod.condition, b, ctx)) {
      const discount = Math.max(0, evalExpr(mod.discount, b, ctx));
      base = Math.max(mod.min ?? 1, base - discount);
    }
  }
  if (_discountApplies(b, pid, card)) {
    const pd = b._next_play_discount;
    base = Math.max(pd.min ?? 1, base - pd.discount);
  }
  return base;
}

function consumeNextPlayDiscount(b, pid, card) {
  if (_discountApplies(b, pid, card)) delete b._next_play_discount;
}

module.exports = { effectivePlayCost, consumeNextPlayDiscount };

});
define("lib/effects.js", function(module, exports, require){
'use strict';

const P = require('./primitives');
const { DB, SCRIPTS } = require('./cards');
const { evalExpr, evalCondition } = require('./eval');
const { matchFilter } = require('./filters');
const { trace, traceEffect } = require('./trace');
const { shuffle, randFloat } = require('./rng');
const { resolveTarget: _resolveTarget, describeFilter: _describeFilter } = require('./select');
const CHOICE_TYPES = require('../data/choice-types.json');


function revealedRefs(bound) {
  return (Array.isArray(bound) ? bound : bound ? [bound] : [])
    .map(r => ({ iid: r.iid, card_id: r.card_id }));
}

function fightOutcome(atk) {
  if (!!atk._att_autowin !== !!atk._def_autowin)
    return { attLoses: !!atk._def_autowin, defLoses: !!atk._att_autowin };
  return { attLoses: atk._dp >= atk._ap, defLoses: atk._ap >= atk._dp };
}

function resolveEffect(effect, b, ctx) {
  if (!effect || !effect.action) return { continue: true };

  switch (effect.action) {

    case 'Optional': {
      if (Array.isArray(effect.body) && effect.body.length > 0) {

        const sourceName = DB[ctx.self_card_id]?.name || null;
        const choice_needed = {
          kind: 'confirm_optional',
          bind_pid: effect.chooser === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid,
          prompt: effect.prompt || (sourceName ? `Use ${sourceName}?` : 'Optional effect'),
          pending_body: effect.body,
          otherwise_body: effect.otherwise || null,
          optional: true,
          source_card_id: ctx?.self_card_id,
          source_pid:     ctx?.self_pid,
        };

        if (effect.reveal_from) {
          const refs = revealedRefs(ctx.bindings[effect.reveal_from]);
          if (refs.length) choice_needed.context = { revealed_refs: refs };
        }

        if (effect.accept_label)  choice_needed.accept_label  = effect.accept_label;
        if (effect.decline_label) choice_needed.decline_label = effect.decline_label;
        return { continue: false, no_repush: true, choice_needed };
      }
      return { continue: true };
    }

    case 'ChooseAmount': {
      const min = evalExpr(effect.min, b, ctx);
      const max = evalExpr(effect.max, b, ctx);
      return {
        continue: false,
        no_repush: true,
        choice_needed: {
          kind: 'choose_amount',
          bind_pid: effect.chooser === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid,
          bind_to: effect.bind_to || effect.bind,
          prompt: effect.prompt || 'Choose amount',
          min, max,
          exclude_zero: !!effect.exclude_zero,
        },
      };
    }

    case 'ChooseCardType': {
      return {
        continue: false,
        no_repush: true,
        choice_needed: {
          kind: 'choose_card_type',
          bind_pid: effect.chooser === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid,
          bind_to: effect.bind_to || effect.bind,
          prompt: effect.prompt || 'Choose a card type',
          options: effect.options || ['Unit', 'Gear', 'Program'],
        },
      };
    }

    case 'If': {
      const ok = evalCondition(effect.cond, b, ctx);
      const branch = ok ? effect.then : effect.else;
      if (Array.isArray(branch) && branch.length > 0)
        return { continue: true, queue: branch };
      return { continue: true };
    }

    case 'AddBadge': {

      b.badges = b.badges || [];
      b._badge_seq = (b._badge_seq || 0) + 1;
      b.badges.push({
        id:             b._badge_seq,
        owner_pid:      ctx.self_pid,
        trigger:        effect.trigger,
        condition:      effect.condition || null,
        effect:         effect.effect || [],
        source_card_id: ctx.self_card_id,
      });
      return { continue: true };
    }

    // ─── Card flow ──────────────────────────────────────────────────────────

    case 'Draw': {
      const n = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;
      const pid = effect.side === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid;
      P.draw(b, pid, n);
      return { continue: true };
    }

    case 'BindValue': {
      ctx.bindings[effect.bind_to || effect.bind] = evalExpr(effect.value, b, ctx);
      return { continue: true };
    }

    case 'Discard': {
      const n = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;
      if (effect.target) {
        const r = _resolveTarget(effect.target, b, ctx);
        if (!r.ok) return { continue: false, choice_needed: r.halt };
        const bound = r.value;
        if (Array.isArray(bound)) for (const c of bound) P.discardHandIid(b, c._pid, c.iid);
        else if (bound) P.discardHandIid(b, bound._pid, bound.iid);
      } else {
        P.discardHandTop(b, ctx.self_pid, n);
      }
      return { continue: true };
    }

    case 'Mill': {
      const n   = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;
      const pid = effect.side === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid;
      const milled = P.mill(b, pid, n);
      if (effect.bind) ctx.bindings[effect.bind] = milled.map(r => ({ ...r, _pid: pid }));
      return { continue: true };
    }

    case 'SellTopCard': {
      const ref = b[ctx.self_pid].zones.deck.shift();
      if (ref) b[ctx.self_pid].zones.eddies.push({ iid: ref.iid, card_id: ref.card_id, state: 'ready' });
      return { continue: true };
    }

    case 'RecoverFromTrash': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (bound) P.recoverIid(b, bound._pid, bound.iid);
      return { continue: true };
    }

    case 'SelectTarget': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      return { continue: true };
    }

    case 'RevealTop': {
      const n    = evalExpr(effect.n, b, ctx);
      const pid  = ctx.self_pid;
      const deck = b[pid].zones.deck;
      const topN = deck.splice(0, Math.min(n, deck.length));
      if (effect.bind) ctx.bindings[effect.bind] = topN;
      return { continue: true };
    }

    case 'AckReveal': {
      const refs = revealedRefs(ctx.bindings[effect.from]);
      if (refs.length === 0) return { continue: true };
      return {
        continue: false,
        no_repush: true,
        choice_needed: {
          kind: 'acknowledge_reveal',
          bind_pid: ctx.self_pid,
          revealed_refs: refs,
          context: { revealed_refs: refs },
          prompt: effect.prompt || 'Revealed from the top of your deck',
        },
      };
    }

    case 'TakeFromBound': {
      const fromName = effect.from;
      const bound    = ctx.bindings[fromName];
      if (!Array.isArray(bound) || bound.length === 0) return { continue: true };
      const pid      = ctx.self_pid;
      const kept     = effect.take_none ? []
        : effect.filter ? bound.filter(r => matchFilter(r, effect.filter, b, ctx))
        : bound;
      const keptSet  = new Set(kept.map(r => r.iid));
      const rest     = bound.filter(r => !keptSet.has(r.iid));
      b._reveals = b._reveals || [];
      b._reveals.push({
        pid,
        revealed: bound.map(r => r.card_id),
        picked:   kept.map(r => r.card_id),
      });
      for (const ref of kept) b[pid].zones.hand.push(ref);
      if (effect.trash_remainder) {
        b[pid].zones.trash.push(...rest);
      } else if (effect.to_top) {
        b[pid].zones.deck.unshift(...rest);      // "keep it on top of your deck"
      } else {
        b[pid].zones.deck.push(...shuffle(b, rest));
      }

      delete ctx.bindings[fromName];
      return { continue: true };
    }

    case 'SearchTopN': {
      const n        = evalExpr(effect.n, b, ctx);
      const takeUpTo = evalExpr(effect.take_up_to, b, ctx);
      const pid      = ctx.self_pid;
      const deck     = b[pid].zones.deck;
      const topN     = deck.splice(0, Math.min(n, deck.length));
      const eligible = effect.filter
        ? topN.filter(r => matchFilter(r, effect.filter, b, ctx))
        : topN;

      if (effect.auto_take_all && eligible.length > 0) {
        const eligibleSet = new Set(eligible.map(r => r.iid));
        const kept = topN.filter(r => eligibleSet.has(r.iid));
        const rest = topN.filter(r => !eligibleSet.has(r.iid));
        b._reveals = b._reveals || [];
        b._reveals.push({ pid, revealed: topN.map(r => r.card_id), picked: kept.map(r => r.card_id) });
        for (const ref of kept) b[pid].zones.hand.push(ref);
        if (effect.trash_remainder) {
          b[pid].zones.trash.push(...rest);
        } else {
          deck.push(...shuffle(b, rest));
        }
        return { continue: true };
      }
      if (eligible.length === 0 || takeUpTo === 0) {
        if (topN.length) {
          b._reveals = b._reveals || [];
          b._reveals.push({
            pid,
            revealed: topN.map(r => r.card_id),
            picked:   [],
          });
        }

        if (eligible.length === 0 && effect.filter) {
          const sourceName = DB?.[ctx.self_card_id]?.name || ctx.self_card_id || '?';
          b._auto_picks = b._auto_picks || [];
          b._auto_picks.push({ pid, desc: `${sourceName}: no ${_describeFilter(effect.filter)} in top ${n}` });
        }
        if (effect.trash_remainder) {
          b[pid].zones.trash.push(...topN);
        } else {
          deck.push(...shuffle(b, topN));
        }
        return { continue: true };
      }
      return {
        continue: false,
        no_repush: true,
        choice_needed: {
          kind:            'choose_from_top_n',
          bind_pid:        pid,
          prompt:          effect.prompt || `Choose up to ${takeUpTo} card${takeUpTo !== 1 ? 's' : ''}`,
          available_refs:  topN,
          eligible_iids:   eligible.map(r => r.iid),
          take_up_to:      takeUpTo,
          trash_remainder: !!effect.trash_remainder,
        },
      };
    }

    case 'ScryTrash': {
      const n         = evalExpr(effect.n, b, ctx);
      const trashUpTo = evalExpr(effect.trash_up_to, b, ctx);
      const pid       = ctx.self_pid;
      const deck      = b[pid].zones.deck;
      const topN      = deck.splice(0, Math.min(n, deck.length));
      const eligible  = effect.filter ? topN.filter(r => matchFilter(r, effect.filter, b, ctx)) : topN;

      if (eligible.length === 0 || trashUpTo === 0) {
        deck.unshift(...topN);                       // nothing trashed → returned to top, in order
        if (topN.length) {
          b._reveals = b._reveals || [];
          b._reveals.push({ pid, revealed: topN.map(r => r.card_id), picked: [] });
        }
        return { continue: true };
      }

      const minTake = Math.min(
        effect.min_take !== undefined ? evalExpr(effect.min_take, b, ctx) : 0,
        trashUpTo, eligible.length);

      return {
        continue: false,
        no_repush: true,
        choice_needed: {
          kind:           'choose_from_top_n',
          bind_pid:       pid,
          prompt:         effect.prompt || `Choose up to ${trashUpTo} card${trashUpTo !== 1 ? 's' : ''} to trash`,
          available_refs: topN,
          eligible_iids:  eligible.map(r => r.iid),
          take_up_to:     trashUpTo,
          take_min:       minTake,
          scry_trash:     true,
        },
      };
    }

    case 'RivalDiscards': {
      const TEMP_BIND = '_rd_pick';
      const pid = P.opponent(ctx.self_pid);
      const n   = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;

      const picked = ctx.bindings[TEMP_BIND];
      if (picked) {
        delete ctx.bindings[TEMP_BIND];
        const card = b[pid].zones.hand.find(x => x.iid === picked.iid);
        if (card) {
          P.discardHandIid(b, pid, card.iid);
          if (effect.bind && n <= 1)
            ctx.bindings[effect.bind] = { ...card, _pid: pid, cost: DB[card.card_id]?.cost ?? 0 };
        }
        if (n > 1) return { continue: true, queue: [{ ...effect, n: n - 1 }] };
        return { continue: true };
      }

      const hand = b[pid].zones.hand;
      const pool = effect.filter ? hand.filter(r => matchFilter(r, effect.filter, b, ctx)) : [...hand];
      if (pool.length === 0) return { continue: true }; 

      return {
        continue: false,
        choice_needed: {
          kind: 'choose_card_in_hand',
          bind_to: TEMP_BIND,
          bind_pid: pid,
          prompt: `Choose a card to discard${n > 1 ? ` (${n} remaining)` : ''}`,
          available_iids: pool.map(r => r.iid),
        },
      };
    }

    // ─── Gig mutations ──────────────────────────────────────────────────────

    case 'IncreaseGig':
    case 'DecreaseGig':
    case 'AdjustGig':
    case 'SetGigValue': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const amt = evalExpr(effect.amount, b, ctx);
      const list = Array.isArray(bound) ? bound : [bound];
      let lastNewGig = null;
      let lastPid    = null;
      let lastPrev   = null;
      for (const gig of list) {
        let result;
        if      (effect.action === 'IncreaseGig') result = P.increaseGig(b, gig.iid, amt);
        else if (effect.action === 'DecreaseGig') result = P.decreaseGig(b, gig.iid, amt);
        else if (effect.action === 'AdjustGig')   result = P.adjustGig  (b, gig.iid, amt);
        else                                      result = P.setGigValue(b, gig.iid, amt);
        if (!result) continue; 
        const { pid: actualPid, die: newGig, prev: oldValue } = result;

        if (newGig.value !== oldValue && actualPid !== ctx.self_pid) {
          ctx._post_gig_changed = (ctx._post_gig_changed || []).concat([{
            pid: actualPid, iid: gig.iid, old_value: oldValue, new_value: newGig.value,
          }]);
        }
        lastNewGig = newGig;
        lastPid    = actualPid;
        lastPrev   = oldValue;
      }

      if (lastNewGig && effect.target.bind) {
        ctx.bindings[effect.target.bind] = { ...lastNewGig, _pid: lastPid, prev_value: lastPrev };
      }

      return { continue: true };
    }

    case 'RerollGig': {
      const data = ctx.event_data;
      const die  = data && b[data.gig_pid]?.zones?.gigs?.find(g => g.iid === data.gig_iid);
      if (!die) return { continue: true };
      die.value  = 1 + (0 | randFloat(b, `d.${die.iid}.t${b.turn_number}.reroll`) * die.sides);
      data.value = die.value;
      trace(b, `T${b.turn_number}/reroll ${data.gig_pid}#${die.iid} ${die.value}d${die.sides}`);
      return { continue: true };
    }

    case 'TransferGig': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const gig = r.value;
      if (!gig) return { continue: true };
      const dest = effect.to === 'controller' ? ctx.self_pid : P.opponent(ctx.self_pid);
      const moved = P.transferGig(b, gig.iid, dest);
      if (!moved) return { continue: true };   // already at dest, or no longer on the board

      const src = P.findHostOfGear(b, ctx.self_pid, ctx.self_iid) ||
                  P.findOnBoard(b, ctx.self_pid, ctx.self_iid);
      return { continue: true, queue: [{
        action: '_FireSubEvent', event: 'OnStealGigs',
        sub_ctx: {
          source_pid: dest, source_iid: src?.iid, source_card_id: src?.card_id,
          event_data: { stolen_gigs: [{ ...moved, _pid: dest }] },
        },
      }]};
    }

    case 'SwapGig': {
      const ra = _resolveTarget(effect.a, b, ctx);
      
      if (!ra.ok) return { continue: false, choice_needed: ra.halt };
      const rb = _resolveTarget(effect.b, b, ctx);
      
      if (!rb.ok) return { continue: false, choice_needed: rb.halt };
      const gigA = Array.isArray(ra.value) ? ra.value[0] : ra.value;
      const gigB = Array.isArray(rb.value) ? rb.value[0] : rb.value;
      
      if (!gigA || !gigB || gigA.iid === gigB.iid) return { continue: true };
      const pidA = P.findGigOwner(b, gigA.iid);
      const pidB = P.findGigOwner(b, gigB.iid);

      if (!pidA || !pidB || pidA === pidB) {
        trace(b, `T${b.turn_number}/warn SwapGig: gigs not on opposite sides — skipped`);
        return { continue: true };
      }
      const va = b[pidA].zones.gigs.find(g => g.iid === gigA.iid).value;
      const vb = b[pidB].zones.gigs.find(g => g.iid === gigB.iid).value;

      P.transferGig(b, gigA.iid, pidB);
      P.transferGig(b, gigB.iid, pidA);

      trace(b, `T${b.turn_number}/gig swap ${pidA}#${gigA.iid}(${va}) <-> ${pidB}#${gigB.iid}(${vb})`);

      const victim   = pidA === ctx.self_pid ? pidB : pidA;
      const newDie   = pidA === ctx.self_pid ? gigA : gigB;
      const oldValue = pidA === ctx.self_pid ? vb   : va;
      const newValue = pidA === ctx.self_pid ? va   : vb;

      if (victim !== ctx.self_pid && oldValue !== newValue) {
        ctx._post_gig_changed = (ctx._post_gig_changed || []).concat([{
          pid: victim, iid: newDie.iid, old_value: oldValue, new_value: newValue,
        }]);
      }
      return { continue: true };
    }

    // ─── Field mutations ────────────────────────────────────────────────────

    case 'Defeat': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      return { continue: true, queue: list.map(u => (
        { action: '_MaybeDefeat', pid: u._pid, iid: u.iid, post: true })) };
    }

    case 'DefeatGear': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const g of list) P.defeatGear(b, g._pid, g.iid);
      return { continue: true };
    }

    case 'ReturnToHand': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const u of list) P.returnToHand(b, u._pid, u.iid);
      return { continue: true };
    }

    case 'BottomDeckFromField': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      // Array-aware so quantifier:'all' works (Towerfall). A single ref becomes
      // a one-element list, so every prior single-target caller is unchanged.
      const list = Array.isArray(bound) ? bound : [bound];
      for (const u of list) P.bottomDeckFromField(b, u._pid, u.iid);
      return { continue: true };
    }

    case 'RemoveFromGame': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (bound) P.removeFromGame(b, bound._pid, bound.iid);
      return { continue: true };
    }

    // ─── State ──────────────────────────────────────────────────────────────

    case 'Spend': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      ctx._post_spends = ctx._post_spends || [];
      for (const u of list) {
        P.spendAsset(b, u._pid, u.iid);
        ctx._post_spends.push({ pid: u._pid, iid: u.iid, card_id: u.card_id });
      }
      return { continue: true };
    }
    case 'Ready': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const u of list) P.readyAsset(b, u._pid, u.iid);
      return { continue: true };
    }
    case 'SpendSelf': {
      if (ctx.self_iid && ctx.self_pid) {
        P.spendAsset(b, ctx.self_pid, ctx.self_iid);
        ctx._post_spends = ctx._post_spends || [];
        ctx._post_spends.push({ pid: ctx.self_pid, iid: ctx.self_iid, card_id: ctx.self_card_id });
      }
      return { continue: true };
    }
    case 'PayEddies': {
      const n = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;
      if (n <= 0) return { continue: true };
      const spent = P.spendEddies(b[ctx.self_pid], n);
      if (!spent) return { continue: true };            // unaffordable — silent no-op
      if (effect.bind) ctx.bindings[effect.bind] = true;
      return { continue: true, queue: spent.map(r => ({
        action: '_FireSubEvent', event: 'OnSpent',
        sub_ctx: { source_pid: ctx.self_pid, source_iid: r.iid, source_card_id: r.card_id } })) };
    }

    case 'ReadyEddie': {
      const n = effect.n !== undefined ? evalExpr(effect.n, b, ctx) : 1;
      let readied = 0;
      for (const e of b[ctx.self_pid].zones.eddies) {
        if (readied >= n) break;
        if (e.state === 'spent') { e.state = 'ready'; readied++; }
      }
      return { continue: true };
    }

    // ─── Modifiers ──────────────────────────────────────────────────────────

    case 'GrantTempPower': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const amt = evalExpr(effect.amount, b, ctx);
      const list = Array.isArray(bound) ? bound : [bound];
      for (const u of list) P.addTempPower(b, u._pid, u.iid, amt, effect.when);
      return { continue: true };
    }
    case 'GrantTempKeyword': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      let until = null;
      if (effect.until === 'controller_next_turn') {
        until = { pid: ctx.self_pid, turn: b.turn_number + 2 };
      } else if (effect.until && effect.until.pid && typeof effect.until.turn === 'number') {
        until = effect.until;
      }
      for (const u of list) P.grantTempKeyword(b, u._pid, u.iid, effect.keyword, until);
      return { continue: true };
    }
    case 'ModifyStealCount': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const amt = evalExpr(effect.amount, b, ctx);
      const list = Array.isArray(bound) ? bound : [bound];
      for (const t of list) {
        const u = P.findOnBoard(b, t._pid, t.iid);
        if (u) u._steal_mod = (u._steal_mod || 0) + amt;
      }
      return { continue: true };
    }

    // ─── Equipment ──────────────────────────────────────────────────────────

    case 'Equip': {
      const rs = _resolveTarget(effect.source, b, ctx);
      if (!rs.ok) return { continue: false, choice_needed: rs.halt };
      const gear = rs.value;
      if (!gear) return { continue: true };

      const rd = _resolveTarget(effect.dest, b, ctx);
      if (!rd.ok) return { continue: false, choice_needed: rd.halt };
      const host = rd.value;
      if (!host) return { continue: true };

      if (gear._host_iid !== undefined) {
        const hostSrc = P.findHostOfGear(b, gear._pid, gear.iid);
        if (hostSrc) {
          const idx = hostSrc.equipped_gear.findIndex(g => g.iid === gear.iid);
          if (idx !== -1) hostSrc.equipped_gear.splice(idx, 1);
        }
      } else if (effect.source.zone === 'hand') {
        const idx = b[gear._pid].zones.hand.findIndex(r => r.iid === gear.iid);
        if (idx !== -1) b[gear._pid].zones.hand.splice(idx, 1);
      }
      P.equipGear(b, host._pid, gear, host.iid);
      return { continue: true };
    }

    // ─── Scheduling ─────────────────────────────────────────────────────────

    case 'ScheduleDefeat': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const u of list) P.scheduleDefeat(b, u._pid, u.iid, ctx.self_card_id, effect.condition);
      return { continue: true };
    }

    // ─── Misc ───────────────────────────────────────────────────────────────

    case 'MarkPeeked': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const t of list) {
        const u = P.findOnBoard(b, t._pid, t.iid);
        if (u) u._peeked = true;
      }
      return { continue: true };
    }

    case 'CompelAttack': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const list = Array.isArray(bound) ? bound : [bound];
      for (const t of list) {
        const u = P.findOnBoard(b, t._pid, t.iid);
        if (u) u._must_attack_on = b.turn_number + 1;   // the unit's controller's next turn
      }
      return { continue: true };
    }

    case 'CallLegend': {
      if (b[ctx.self_pid]?.called_legend_this_turn) return { continue: true };
      const target = effect.target || {
        bind: '_call_pick', type: 'Legend', side: 'friendly',
        face: 'face_down', chooser: 'controller', optional: true,
      };
      const r = _resolveTarget(target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };

      const leg = b[bound._pid].zones.legends.find(l => l.iid === bound.iid);
      if (!leg || leg.face === 'face_up') return { continue: true };
      leg.face = 'face_up';
      b[bound._pid].called_legend_this_turn = true;

      const subCtx = { source_pid: bound._pid, source_iid: leg.iid, source_card_id: leg.card_id };
      return { continue: true, queue: [
        { action: '_FireSubEvent', event: 'OnCall', sub_ctx: subCtx },
        { action: '_FireSubEvent', event: 'OnFlip', sub_ctx: subCtx },
      ]};
    }

    case 'PlayFromZone': {
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };

      const fromZone = effect.target.zone || 'trash';
      const toZone   = effect.to || 'trash';
      let zoneArr, idx = -1;
      if (fromZone === 'hand_or_trash') {
        for (const z of ['hand', 'trash']) {
          const a = b[bound._pid].zones[z];
          const i = a ? a.findIndex(rr => rr.iid === bound.iid) : -1;
          if (i !== -1) { zoneArr = a; idx = i; break; }
        }
      } else {
        zoneArr = b[bound._pid].zones[fromZone];
        idx = zoneArr ? zoneArr.findIndex(rr => rr.iid === bound.iid) : -1;
      }
      if (idx === -1) return { continue: true };

      let spentForCost = [];
      if (effect.pay_cost) {

        const { effectivePlayCost, consumeNextPlayDiscount } = require('./cost');
        const card = DB[bound.card_id] || {};
        const cost = effectivePlayCost(b, ctx.self_pid, bound, card);
        if (cost > 0) {
          const paid = P.spendEddies(b[ctx.self_pid], cost);
          if (!paid) return { continue: true };
          spentForCost = paid;
        }
        consumeNextPlayDiscount(b, ctx.self_pid, card);
      }

      const [ref] = zoneArr.splice(idx, 1);
      if (DB[ref.card_id]?.type === 'Program')
        b[ctx.self_pid]._played_program_this_turn = true;
      const spentQueue = spentForCost.map(s => ({ action: '_FireSubEvent', event: 'OnSpent',
        sub_ctx: { source_pid: ctx.self_pid, source_iid: s.iid, source_card_id: s.card_id } }));
      const subCtx = { source_pid: bound._pid, source_iid: ref.iid, source_card_id: ref.card_id };

      if (toZone === 'field' && (DB[ref.card_id]?.type === 'Unit')) {
        const unit = { iid: ref.iid, card_id: ref.card_id, state: 'ready', equipped_gear: [], entered_play_turn: b.turn_number };
        return { continue: true, queue: [
          ...spentQueue,
          { action: '_PlaceInZone',  pid: bound._pid, ref: unit, zone: 'field' },
          { action: '_FireSubEvent', event: 'OnPlay',        sub_ctx: subCtx },
          { action: '_FireSubEvent', event: 'OnCardPlayed',  sub_ctx: subCtx },
        ]};
      }

      return { continue: true, queue: [
        ...spentQueue,
        { action: '_FireSubEvent', event: 'OnPlay',        sub_ctx: subCtx },
        { action: '_FireSubEvent', event: 'OnCardPlayed',  sub_ctx: subCtx },
        { action: '_PlaceInZone',  pid: bound._pid, ref, zone: toZone },
      ]};
    }

    case 'PlayGearFromZone': {
      const rg = _resolveTarget(effect.target, b, ctx);
      if (!rg.ok) return { continue: false, choice_needed: rg.halt };
      const gearRef = rg.value;
      if (!gearRef) return { continue: true };

      const dest = effect.dest || { type: 'Unit', side: 'friendly', chooser: 'controller' };
      const rh = _resolveTarget(dest, b, ctx);
      if (!rh.ok) return { continue: false, choice_needed: rh.halt };
      const host = rh.value;
      if (!host) return { continue: true };

      const srcZone = b[gearRef._pid].zones[effect.target.zone || 'hand'];
      const idx = srcZone ? srcZone.findIndex(c => c.iid === gearRef.iid) : -1;
      if (idx === -1) return { continue: true };
      const [ref] = srcZone.splice(idx, 1);
      P.equipGear(b, host._pid, ref, host.iid);

      const subCtx = { source_pid: gearRef._pid, source_iid: ref.iid, source_card_id: ref.card_id };
      return { continue: true, queue: [
        { action: '_FireSubEvent', event: 'OnPlay',       sub_ctx: subCtx },
        { action: '_FireSubEvent', event: 'OnCardPlayed', sub_ctx: subCtx },
      ]};
    }

    case 'RestrictGigSteals': {
      // Board-level, duration-scoped limit on steals from this player's Gig row.
      // forbid 'above_power' (default): attacker may only take Gigs valued <= its
      // power (Chrome Fang). 'below_power': only Gigs valued >= its power
      // (Westbrook Netrunner). `attacker` (CardFilter) scopes which raiders are
      // limited — card-def type, so a GO_SOLO'd Legend is still a Legend.
      const until = effect.until === 'controller_next_turn'
        ? { pid: ctx.self_pid, turn: b.turn_number + 2 }
        : (effect.until && typeof effect.until.turn === 'number' ? effect.until : null);
      const entry = {
        protected_pid: ctx.self_pid,
        forbid:        effect.forbid === 'below_power' ? 'below_power' : 'above_power',
        attacker:      effect.attacker || null,
        until_pid:     until ? until.pid : ctx.self_pid,
        until_turn:    until ? until.turn : b.turn_number + 2,
      };
      const key = e => e.protected_pid + '|' + e.forbid + '|' + JSON.stringify(e.attacker);
      b._steal_power_limits = (b._steal_power_limits || [])
        .filter(e => key(e) !== key(entry));
      b._steal_power_limits.push(entry);
      return { continue: true };
    }

    case 'PreventFightDefeat': {
      b._fight_shield = b._fight_shield || {};
      b._fight_shield[ctx.self_pid] = true;
      return { continue: true };
    }

    case 'DiscountGoSolo': {
      // Targeted, turn-scoped GO SOLO discount (Nocturne OP55 N1): the chosen
      // legend's solo cost drops by `amount`, floored at `min`. Stored on the
      // legend ref, read by events.js goSoloCost, wiped by clearTransients.
      const r = _resolveTarget(effect.target, b, ctx);
      if (!r.ok) return { continue: false, choice_needed: r.halt };
      const bound = r.value;
      if (!bound) return { continue: true };
      const amt = evalExpr(effect.amount, b, ctx);
      const list = Array.isArray(bound) ? bound : [bound];
      for (const l of list) {
        const leg = b[l._pid].zones.legends.find(x => x.iid === l.iid);
        if (leg) leg._solo_discount = { amount: amt, min: effect.min ?? 1 };
      }
      return { continue: true };
    }

    case 'DiscountNextPlay': {
      const discount = Math.max(0, evalExpr(effect.amount, b, ctx));
      b._next_play_discount = {
        pid:    ctx.self_pid,
        filter: effect.filter || null,
        discount,
        min:    effect.min ?? 1,
      };
      return { continue: true };
    }

    case '_FireSubEvent': {
      const { fireEvent } = require('./events');
      const result = fireEvent(b, effect.event, effect.sub_ctx, effect.opts);
      if (result?.halted) return { continue: false, fire_event_halt: result };
      return { continue: true };
    }

    case '_PlaceInZone': {
      const arr = b[effect.pid]?.zones?.[effect.zone];
      if (arr && effect.ref) arr.push(effect.ref);
      return { continue: true };
    }

    // ─── Defeat replacement window ──────────────────────────────────────────
    // Every defeat splits into _MaybeDefeat (opens OnWouldBeDefeated while the
    // unit is still on the field) then _CommitDefeat. A listener may cancel it
    // with PreventPendingDefeat — Jackie Welles pays 1 €$ to die instead.
    // `post` preserves each call site's original OnDefeated timing: the Defeat
    // action defers to the post-effect drain, fight/end-of-turn queue it inline.

    case '_MaybeDefeat': {
      const u = P.findOnBoard(b, effect.pid, effect.iid);
      if (!u) return { continue: true };
      b._pending_defeats = b._pending_defeats || [];
      b._pending_defeats.push({ pid: effect.pid, iid: effect.iid, prevented: false });
      return { continue: true, queue: [
        { action: '_FireSubEvent', event: 'OnWouldBeDefeated',
          sub_ctx: { source_pid: effect.pid, source_iid: effect.iid, source_card_id: u.card_id } },
        { action: '_CommitDefeat', pid: effect.pid, iid: effect.iid, post: !!effect.post },
      ]};
    }

    case '_CommitDefeat': {
      const pending = (b._pending_defeats || []).pop();
      if (pending?.prevented) {
        b._logEvents = b._logEvents || [];
        b._logEvents.push({ msg: `${DB[P.findOnBoard(b, effect.pid, effect.iid)?.card_id]?.name || 'Unit'} is not defeated`, type: 'combat' });
        return { continue: true };
      }
      const d = P.defeatUnit(b, effect.pid, effect.iid);
      if (!d) return { continue: true };
      if (effect.post) {
        ctx._post_defeats = (ctx._post_defeats || []).concat([{ pid: effect.pid, ref: d }]);
        return { continue: true };
      }
      return { continue: true, queue: [{ action: '_FireSubEvent', event: 'OnDefeated',
        sub_ctx: { source_pid: effect.pid, source_iid: d.iid, source_card_id: d.card_id,
                   event_data: { gear_count: (d.equipped_gear || []).length } } }] };
    }

    // ─── Steal replacement window ───────────────────────────────────────────
    // One window per chosen gig, opened while the gig is still in the victim's
    // row. OnStealGigs fires once at the end over the gigs that survived.

    case '_MaybeStealGig': {
      const st = b._steal_pending;
      if (!st) return { continue: true };
      const g = b[st.victim].zones.gigs.find(x => x.iid === effect.gig_iid);
      if (!g) return { continue: true };                 // gone since the pick
      b._pending_steal = { gig_iid: effect.gig_iid, prevented: false };
      return { continue: true, queue: [
        { action: '_FireSubEvent', event: 'OnWouldStealGig',
          sub_ctx: { source_pid: st.pid, source_iid: st.attacker_iid, source_card_id: st.attacker_card_id,
                     event_data: { gig: [{ ...g, _pid: st.victim }], value: g.value, sides: g.sides } } },
        { action: '_CommitStealGig', gig_iid: effect.gig_iid },
      ]};
    }

    case '_CommitStealGig': {
      const pend = b._pending_steal;
      delete b._pending_steal;
      const st = b._steal_pending;
      if (!st || pend?.prevented) return { continue: true };
      const g = P.transferGig(b, effect.gig_iid, st.pid);
      if (g) st.taken.push(g);
      return { continue: true };
    }

    case '_FinishSteal': {
      const st = b._steal_pending;
      delete b._steal_pending;
      if (!st) return { continue: true };
      const attU = P.findOnBoard(b, st.pid, st.attacker_iid);
      if (attU && st.taken.length) {
        attU._combat_this_turn    = true;
        attU._stole_gig_this_turn = true;
      }
      return { continue: true, queue: [
        { action: '_FireSubEvent', event: 'OnStealGigs',
          sub_ctx: { source_pid: st.pid, source_iid: st.attacker_iid, source_card_id: attU?.card_id || st.attacker_card_id,
                     event_data: { stolen_gigs: st.taken.map(g => ({ ...g, _pid: st.pid })) } } },
        { action: '_EndAttack', steal: true },
      ]};
    }

    case 'PreventPendingSteal': {
      if (b._pending_steal) b._pending_steal.prevented = true;
      return { continue: true };
    }

    case 'PreventPendingDefeat': {
      const top = (b._pending_defeats || [])[b._pending_defeats.length - 1];
      if (top) top.prevented = true;
      return { continue: true };
    }

    // ─── Engine-internal continuation actions (not card DSL) ────────────────
    // Fight stages, end-of-turn cleanup, and attack teardown expressed as
    // ordinary queue items, so mid-flow halts resume through the standard
    // effect machinery.

    case '_FightInit': {
      const atk = b.current_attack;
      const pid = b.active_player, opp = P.opponent(pid);
      const attU = b[pid].zones.field.find(u => u.iid === atk.attacker_iid);
      const defU = atk.target.kind === 'unit' ? b[opp].zones.field.find(u => u.iid === atk.target.iid) : null;
      if (!attU || !defU) return { continue: true };   // no fight — later stages no-op on _ap undefined
      const { applyStaticPower, alwaysWinsFight, effectiveKeywords } = require('./events');
      attU._combat_this_turn = true;
      defU._combat_this_turn = true;
      atk._ap           = applyStaticPower(b, pid, attU, { role: 'attacker', during_fight: true, opp_type: DB[defU.card_id]?.type });
      atk._dp           = applyStaticPower(b, opp, defU, { role: 'defender', during_fight: true, opp_type: DB[attU.card_id]?.type });
      atk._att_autowin  = alwaysWinsFight(b, pid, attU, defU.card_id);
      atk._def_autowin  = alwaysWinsFight(b, opp, defU, attU.card_id);
      atk._attU_card_id = attU.card_id;
      atk._defU_card_id = defU.card_id;
      atk._defU_iid     = defU.iid;
      if (b._fight_shield?.[opp]) { delete b._fight_shield[opp]; atk._shielded_def = true; }
      if (b._fight_shield?.[pid]) { delete b._fight_shield[pid]; atk._shielded_att = true; }
      // FIGHT_IMMUNE is per-unit and lasts the turn — unlike _fight_shield it is
      // not consumed, so it holds across every fight the unit is in.
      if (effectiveKeywords(b, opp, defU).includes('FIGHT_IMMUNE')) atk._shielded_def = true;
      if (effectiveKeywords(b, pid, attU).includes('FIGHT_IMMUNE')) atk._shielded_att = true;
      return { continue: true };
    }

    case '_FightDefeat': {
      const atk = b.current_attack;
      if (!atk || atk._ap === undefined) return { continue: true };
      const pid = b.active_player, opp = P.opponent(pid);
      const isDef = effect.role === 'defender';
      const o     = fightOutcome(atk);
      const loses = isDef ? o.defLoses : o.attLoses;
      const side  = isDef ? opp : pid;
      const iid   = isDef ? atk._defU_iid : atk.attacker_iid;
      if (!loses || !iid) return { continue: true };

      const otherSide = isDef ? pid : opp;
      const otherIid  = isDef ? atk.attacker_iid : atk._defU_iid;
      const otherCid  = isDef ? atk._attU_card_id : atk._defU_card_id;
      const loserCid  = isDef ? atk._defU_card_id : atk._attU_card_id;
      const queue = [
        { action: '_FireSubEvent', event: 'OnLoseFight',
          sub_ctx: { source_pid: side, source_iid: iid, source_card_id: loserCid,
                     event_data: { opposing: otherIid ? [{ iid: otherIid, card_id: otherCid, _pid: otherSide }] : [] } } },
      ];

      // A shielded loser still loses the fight (OnLoseFight above); only its defeat is skipped.
      if (isDef ? atk._shielded_def : atk._shielded_att) {
        b._logEvents = b._logEvents || [];
        b._logEvents.push({ msg: `${DB[loserCid]?.name || 'Unit'} survives the fight (defeat prevented)`, type: 'combat' });
      } else if ((isDef ? atk._ap : atk._dp) > 0) {
        queue.push({ action: '_MaybeDefeat', pid: side, iid });
      }
      return { continue: true, queue };
    }

    case '_FightWin': {
      const atk = b.current_attack;
      if (!atk || atk._ap === undefined) return { continue: true };
      const pid = b.active_player, opp = P.opponent(pid);
      const queue = [];
      const autowin = !!atk._att_autowin !== !!atk._def_autowin;
      const attWon  = autowin ? !!atk._att_autowin : atk._ap > atk._dp;
      const defWon  = autowin ? !!atk._def_autowin : atk._dp > atk._ap;

      if (attWon && b[pid].zones.field.some(u => u.iid === atk.attacker_iid)) {
        queue.push({ action: '_FireSubEvent', event: 'OnWinFight',
          sub_ctx: { source_pid: pid, source_iid: atk.attacker_iid, source_card_id: atk._attU_card_id,
                     event_data: { margin: atk._ap - atk._dp, winner_power: atk._ap, loser_power: atk._dp } } });
      } else if (defWon && atk._defU_iid && b[opp].zones.field.some(u => u.iid === atk._defU_iid)) {
        queue.push({ action: '_FireSubEvent', event: 'OnWinFight',
          sub_ctx: { source_pid: opp, source_iid: atk._defU_iid, source_card_id: atk._defU_card_id,
                     event_data: { margin: atk._dp - atk._ap, winner_power: atk._dp, loser_power: atk._ap } } });
      }
      return { continue: true, queue };
    }

    case '_EndAttack': {
      b.current_attack = null;
      const { checkWin } = require('./rules');
      const winner = effect.steal && b.overtime ? checkWin(b) : null;
      if (winner) b.winner = winner;
      return { continue: true };
    }

    case '_EndTurnCleanup': {
      const items = b.scheduled_effects.splice(0).map(e => ({ action: '_EndTurnDefeat', e }));
      return { continue: true, queue: items };
    }

    case '_EndTurnDefeat': {
      const e = effect.e;
      if (e.kind !== 'defeat_eot') return { continue: true };
      let allowed = true;
      if (e.condition) {
        const u = P.findOnBoard(b, e.pid, e.iid);
        allowed = !!u && evalCondition(e.condition, b,
          { self_pid: e.pid, self_iid: e.iid, self_card_id: u.card_id, bindings: {} });
      }
      const u = allowed ? P.findOnBoard(b, e.pid, e.iid) : null;
      if (!u) return { continue: true };
      if (DB[u.card_id]) {
        b._logEvents = b._logEvents || [];
        const sourceName = e.source_card_id ? DB[e.source_card_id]?.name : null;
        b._logEvents.push({
          msg: sourceName
            ? `End of turn: ${sourceName} defeats ${DB[u.card_id].name}`
            : `End of turn: ${DB[u.card_id].name} defeated`,
          type: 'combat',
        });
      }
      return { continue: true, queue: [{ action: '_MaybeDefeat', pid: e.pid, iid: e.iid }] };
    }

    case '_EndTurnFinish': {
      P.clearTransients(b);
      P.recordTurnEndAndCheckOvertime(b);
      b.active_player = P.opponent(b.active_player);
      b.phase = 'between_turns';
      return { continue: true };
    }

    default:
      trace(b, `T${b.turn_number}/warn unknown action "${effect.action}" skipped`);
      return { continue: true };
  }
}

function _drainPostEffectsToActions(b, ctx) {
  const out = [];

  const gigChanges = ctx._post_gig_changed || [];
  ctx._post_gig_changed = [];
  for (const g of gigChanges) {
    out.push({
      action: '_FireSubEvent',
      event: 'OnGigValueChanged',
      sub_ctx: {
        source_pid: ctx.self_pid || b.active_player,
        event_data: { gig_iid: g.iid, gig_pid: g.pid, old_value: g.old_value, new_value: g.new_value },
      },
    });
  }

  const defeats = ctx._post_defeats || [];
  ctx._post_defeats = [];
  for (const d of defeats) {
    out.push({
      action: '_FireSubEvent',
      event: 'OnDefeated',
      sub_ctx: { source_pid: d.pid, source_iid: d.ref.iid, source_card_id: d.ref.card_id, event_data: { gear_count: (d.ref.equipped_gear || []).length } },
    });
  }

  const spends = ctx._post_spends || [];
  ctx._post_spends = [];
  for (const s of spends) {
    out.push({
      action: '_FireSubEvent',
      event: 'OnSpent',
      sub_ctx: { source_pid: s.pid, source_iid: s.iid, source_card_id: s.card_id },
    });
  }

  return out;
}

function resolveEffects(effects, b, ctx) {
  if (!ctx) return { halted: false };
  ctx.bindings = ctx.bindings || {};
  const queue = Array.isArray(effects) ? [...effects] : [];

  while (true) {
    if (queue.length === 0) {
      const followups = _drainPostEffectsToActions(b, ctx);
      if (followups.length === 0) break;
      queue.push(...followups);
    }

    const frame = queue.shift();
    const r = resolveEffect(frame, b, ctx);
    traceEffect(b, ctx, frame, r);

    if (r.fire_event_halt) {
      return {
        halted: true,
        sub_halted: true,
        fire_event_halt: r.fire_event_halt,
        pending_effects: queue,
        context: ctx,
        choice_needed: r.fire_event_halt.choice_needed,
      };
    }
    if (!r.continue) {
      return {
        halted: true,
        choice_needed: r.choice_needed,
        pending_effects: r.no_repush ? queue : [frame, ...queue],
        context: ctx,
      };
    }
    if (r.queue && r.queue.length) queue.unshift(...r.queue);
  }
  return { halted: false, context: ctx };
}

function resumeEffects(halted, response, b) {
  if (!halted || !halted.pending_effects) return { halted: false };
  const ctx = halted.context;
  ctx.bindings = ctx.bindings || {};

  if (halted.sub_halted && halted.fire_event_halt) {
    const { fireEventResume } = require('./events');
    const inner = fireEventResume(halted.fire_event_halt, response, b);
    if (inner?.halted) {
      return {
        ...halted,
        fire_event_halt: inner,
        choice_needed: inner.choice_needed,
      };
    }
    return resolveEffects(halted.pending_effects, b, ctx);
  }

  const need = halted.choice_needed;
  const bindPid = need.bind_pid;
  const spec = CHOICE_TYPES[need.kind];
  if (!spec) throw new Error(`Unknown choice kind: ${need.kind}`);

  switch (spec.response) {
    case 'iid': {

      if (need.optional && response?.iid == null) {
        ctx.bindings[need.bind_to] = null;
        break;
      }
      if (Array.isArray(need.available_iids) && !need.available_iids.includes(response?.iid))
        throw new Error(`iid ${response?.iid} is not among the offered choices`);
      if (spec.zone === 'equipped') {
        ctx.bindings[need.bind_to] = null;
        for (const p of [bindPid, P.opponent(bindPid)]) {
          const host = P.findHostOfGear(b, p, response.iid);
          if (!host) continue;
          const g = host.equipped_gear.find(x => x.iid === response.iid);
          if (g) { ctx.bindings[need.bind_to] = { ...g, _pid: p, _host_iid: host.iid }; break; }
        }
      } else if (spec.zone === 'in_play') {
        for (const p of [bindPid, bindPid === 'p1' ? 'p2' : 'p1']) {
          const u = P.findOnBoard(b, p, response.iid);
          if (u) { ctx.bindings[need.bind_to] = { ...u, _pid: p }; break; }
        }
      } else if (spec.zone === 'hand_or_trash') {
        for (const z of ['hand', 'trash']) {
          const card = b[bindPid].zones[z]?.find(x => x.iid === response.iid);
          if (card) { ctx.bindings[need.bind_to] = { ...card, _pid: bindPid }; break; }
        }
      } else {
        const card = b[bindPid].zones[spec.zone]?.find(x => x.iid === response.iid);
        if (card) {
          ctx.bindings[need.bind_to] = { ...card, _pid: bindPid };
        } else {
          const otherPid = bindPid === 'p1' ? 'p2' : 'p1';
          const other = b[otherPid].zones[spec.zone]?.find(x => x.iid === response.iid);
          if (other) ctx.bindings[need.bind_to] = { ...other, _pid: otherPid };
        }
      }
      break;
    }
    case 'amount': {
      const n = Number(response?.amount);
      if (!Number.isFinite(n) || n < need.min || n > need.max)
        throw new Error(`Amount ${response?.amount} out of range [${need.min},${need.max}]`);
      if (need.exclude_zero && n === 0)
        throw new Error('Amount cannot be zero');
      if (need.bind_to) ctx.bindings[need.bind_to] = n;
      break;
    }
    case 'accept': {
      if (response.accept !== false) {
        if (need.pending_body?.length) {
          halted = { ...halted, pending_effects: [...need.pending_body, ...halted.pending_effects] };
        }
      } else if (need.otherwise_body?.length) {
        halted = { ...halted, pending_effects: [...need.otherwise_body, ...halted.pending_effects] };
      }
      break;
    }
    case 'card_type': {
      const t = response?.card_type;
      if (!Array.isArray(need.options) || !need.options.includes(t))
        throw new Error(`Card type ${t} is not among the offered options`);
      if (need.bind_to) ctx.bindings[need.bind_to] = t;
      break;
    }
    case 'acknowledge': {
      break;
    }
    case 'selected_iids': {

      if (need.kind === 'choose_units') {
        const eligible = new Set(need.available_iids || []);
        const selected = [...new Set(response.selected_iids || [])].filter(iid => eligible.has(iid));
        if (selected.length > (need.take_up_to ?? Infinity))
          throw new Error(`Cannot select more than ${need.take_up_to} units`);
        const zone = need.zone || spec.zone || 'field';
        const bindings = [];
        for (const iid of selected) {
          const ref = b[bindPid].zones[zone]?.find(x => x.iid === iid);
          if (ref) bindings.push({ ...ref, _pid: bindPid });
        }
        if (need.bind_to) ctx.bindings[need.bind_to] = bindings;
        break;
      }
      const allRefs  = need.available_refs || [];
      const eligible = new Set(need.eligible_iids || []);
      const selected = (response.selected_iids || []).filter(iid => eligible.has(iid));
      if (selected.length > need.take_up_to)
        throw new Error(`Cannot select more than ${need.take_up_to} cards`);
      if (selected.length < (need.take_min || 0))
        throw new Error(`Must select at least ${need.take_min} card${need.take_min !== 1 ? 's' : ''}`);
      const selectedSet = new Set(selected);
      const kept = allRefs.filter(r => selectedSet.has(r.iid));
      const rest = allRefs.filter(r => !selectedSet.has(r.iid));
      if (allRefs.length) {
        b._reveals = b._reveals || [];
        b._reveals.push({
          pid:      bindPid,
          revealed: allRefs.map(r => r.card_id),
          picked:   kept.map(r => r.card_id),
        });
      }
      if (need.scry_trash) {
        for (const ref of kept) b[bindPid].zones.trash.push(ref);
        b[bindPid].zones.deck.unshift(...rest);
        break;
      }
      for (const ref of kept) b[bindPid].zones.hand.push(ref);
      if (need.trash_remainder) {
        b[bindPid].zones.trash.push(...rest);
      } else {
        b[bindPid].zones.deck.push(...shuffle(b, rest));
      }
      break;
    }
  }

  return resolveEffects(halted.pending_effects, b, ctx);
}

module.exports = {
  resolveEffects,
  resumeEffects,
};

});
define("lib/eval.js", function(module, exports, require){
'use strict';

const { DB, SCRIPTS } = require('./cards');
const { opponent, streetCred, findOnBoard, findHostOfGear, readyPool } = require('./primitives');
const { matchCard, matchFilter } = require('./filters');
const { trace } = require('./trace');

function evalExpr(expr, b, ctx) {
  if (expr === undefined || expr === null) return 0;
  if (typeof expr === 'number') return expr;
  if (!expr.op) return 0;

  const side = s => (s === 'opponent' ? opponent(ctx.self_pid) : ctx.self_pid);

  switch (expr.op) {
    case 'lit': return expr.value ?? 0;

    case 'add': return (expr.args || []).reduce((a, x) => a + evalExpr(x, b, ctx), 0);
    case 'sub': {
      const a = expr.args || [];
      if (a.length === 0) return 0;
      return a.slice(1).reduce((x, y) => x - evalExpr(y, b, ctx), evalExpr(a[0], b, ctx));
    }
    case 'mul': {
      let r = 1;
      for (const x of (expr.args || [])) r *= evalExpr(x, b, ctx);
      return r;
    }
    case 'mod': {
      const a = expr.args || [];
      if (a.length < 2) return 0;
      const d = evalExpr(a[1], b, ctx);
      return d === 0 ? 0 : evalExpr(a[0], b, ctx) % d;
    }

    case 'ref': {
      const parts = expr.name.split('.');
      let v = ctx.bindings?.[parts[0]];
      for (let i = 1; i < parts.length && v != null; i++) v = v[parts[i]];
      return typeof v === 'number' ? v : 0;
    }

    case 'binding': return ctx.bindings?.[expr.name] ?? null;

    case 'gig_value': {
      const g = ctx.bindings?.[expr.ref];
      return g?.value ?? 0;
    }
    case 'gig_sides': {
      const g = ctx.bindings?.[expr.ref];
      return g?.sides ?? 0;
    }

    case 'street_cred': return streetCred(b[side(expr.side)]);
    case 'gig_count':   return b[side(expr.side)].zones.gigs.length;
    case 'gig_values':  return b[side(expr.side)].zones.gigs.map(g => g.value);

    case 'value_pair_count': {
      const gigs = b[side(expr.side)].zones.gigs;
      const counts = {};
      for (const g of gigs) counts[g.value] = (counts[g.value] || 0) + 1;
      let pairs = 0;
      for (const v in counts) pairs += Math.floor(counts[v] / 2);
      return pairs;
    }

    case 'count': {
      const pid  = side(expr.side);
      const zone = expr.zone || 'field';
      const cards = b[pid].zones[zone] || [];
      if (!expr.filter) return cards.length;
      let n = 0;
      for (const c of cards) if (matchFilter(c, expr.filter, b, ctx)) n++;
      return n;
    }

    case 'eddie_pool': return readyPool(b[side(expr.side)]);

    case 'gear_count': {
      const hostIid = expr.from_source ? ctx.source_iid
                    : expr.ref         ? ctx.bindings?.[expr.ref]?.iid
                    : ctx.self_iid;
      if (!hostIid) return 0;
      for (const pid of ['p1', 'p2']) {
        const u = b[pid].zones.field.find(x => x.iid === hostIid) ||
                  b[pid].zones.legends.find(x => x.iid === hostIid);
        if (u) return (u.equipped_gear || []).length;
      }
      return 0;
    }

    case 'legend_face_count': {
      const pid = side(expr.side);
      const face = expr.face || 'face_up';
      return b[pid].zones.legends.filter(l => l.face === face).length;
    }

    case 'source_power': {
      const src = ctx.source_pid && ctx.source_iid
        ? findOnBoard(b, ctx.source_pid, ctx.source_iid) : null;
      if (!src) return 0;
      const { applyStaticPower } = require('./events');
      return applyStaticPower(b, ctx.source_pid, src, ctx);
    }

    case 'self_power': {
      const u = _findSelf(b, ctx);
      if (!u) return 0;
      const { applyStaticPower } = require('./events');
      return applyStaticPower(b, ctx.self_pid, u, ctx);
    }

    case 'card_cost': {
      const bound = ctx.bindings?.[expr.ref];
      const ref = Array.isArray(bound) ? bound[0] : bound;
      return DB[ref?.card_id]?.cost ?? 0;
    }

    case 'self_pid':    return ctx.self_pid ?? null;
    case 'opp_pid':     return ctx.self_pid ? (ctx.self_pid === 'p1' ? 'p2' : 'p1') : null;

    case 'event_field': {
      const data = ctx.event_data;
      if (data == null) return 0;
      const m = String(expr.field || '').match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+|\*)\])?(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/);
      if (!m) return 0;
      const [, key, idx, sub] = m;
      let v = data[key];
      if (idx === undefined) return v ?? 0;
      if (idx === '*') {
        if (!Array.isArray(v)) return [];
        return sub ? v.map(x => (x == null ? undefined : x[sub])) : v;
      }
      v = Array.isArray(v) ? v[Number(idx)] : undefined;
      if (sub && v != null) v = v[sub];
      return v ?? 0;
    }

    default:
      // Unknown ops never break a running game — evaluate to 0, leave a trace.
      trace(b, `T${b.turn_number}/warn unknown expr op "${expr.op}" -> 0`);
      return 0;
  }
}

function evalCondition(cond, b, ctx) {
  if (!cond) return true;
  const side = s => (s === 'opponent' ? opponent(ctx.self_pid) : ctx.self_pid);

  switch (cond.cond) {
    case 'True':  return true;
    case 'False': return false;

    case 'And': return (cond.args || []).every(c => evalCondition(c, b, ctx));
    case 'Or':  return (cond.args || []).some (c => evalCondition(c, b, ctx));
    case 'Not': return !evalCondition(cond.arg, b, ctx);

    case 'Compare': return _compare(evalExpr(cond.lhs, b, ctx), cond.op, evalExpr(cond.rhs, b, ctx));

    case 'StreetCred': {
      const p = b[side(cond.side)];
      if (p.zones.gigs.length === 0)
        return cond.op === '<' || cond.op === '<=' || cond.op === '!=';
      return _compare(streetCred(p), cond.op, cond.value);
    }

    case 'GigAtMaxValue': {
      const g = ctx.bindings?.[cond.ref];
      return !!(g && g.value === g.sides);
    }

    case 'IsMinOrMax': {
      const value = evalExpr(cond.value, b, ctx);
      const sides = evalExpr(cond.sides, b, ctx);
      return value === 1 || (sides > 0 && value === sides);
    }

    case 'GigValueExists': {
      const target = evalExpr(cond.value, b, ctx);
      const gigs   = b[side(cond.side)].zones.gigs;
      return gigs.some(g => g.value === target);
    }

    case 'HasSidedPair': {
      const sides = b[side(cond.side)].zones.gigs.map(g => g.sides);
      return sides.some((s, i) => sides.indexOf(s) !== i);
    }

    case 'HasValuePair': {
      const seen = new Set();
      for (const g of b[side(cond.side)].zones.gigs) {
        if (seen.has(g.value)) return true;
        seen.add(g.value);
      }
      return false;
    }

    case 'DistinctGigValueCount': {
      const seen = new Set();
      for (const g of b[side(cond.side)].zones.gigs) seen.add(g.value);
      return _compare(seen.size, cond.op, cond.value);
    }

    case 'HasInZone': {
      const zone  = cond.zone;
      const cards = b[side(cond.side)].zones[zone] || [];
      return cards.some(c => matchFilter(c, cond.filter, b, ctx));
    }
    case 'HasInZoneN': {
      const zone  = cond.zone;
      const cards = b[side(cond.side)].zones[zone] || [];
      let n = 0;
      for (const c of cards) if (matchFilter(c, cond.filter, b, ctx)) n++;
      return n >= (cond.n || 1);
    }

    case 'CanCallLegend': {
      const p = b[ctx.self_pid];
      return !!p && !p.called_legend_this_turn &&
             p.zones.legends.some(l => l.face === 'face_down');
    }

    case 'SelfIsReady': {
      const u = _findSelf(b, ctx);
      return u?.state === 'ready';
    }
    case 'SelfIsSpent': {
      const u = _findSelf(b, ctx);
      return u?.state === 'spent';
    }

    case 'SelfDidCombat': {
      const u = _findSelf(b, ctx);
      return !!(u && u._combat_this_turn);
    }

    case 'SelfStoleGig': {
      const u = _findSelf(b, ctx);
      return !!(u && u._stole_gig_this_turn);
    }

    case 'PlayedProgramThisTurn':
      return !!b[side(cond.side)]._played_program_this_turn;

    case 'SelfEquipsSource': {
      if (!ctx.source_iid || !ctx.self_iid) return false;
      const src = findOnBoard(b, ctx.source_pid, ctx.source_iid);
      return !!(src?.equipped_gear?.some(g => g.iid === ctx.self_iid));
    }

    case 'HostEquipsSelf': {
      const u = _findSelf(b, ctx);
      return (u?.equipped_gear || []).length > 0;
    }

    case 'HostNamed': {
      const host = findHostOfGear(b, ctx.self_pid, ctx.self_iid);
      if (!host) return false;
      return _leadName((DB[host.card_id] || {}).name) === _leadName(cond.name);
    }

    case 'BoundMatches': {
      const ref = ctx.bindings?.[cond.ref];
      if (!ref) return false;
      if (Array.isArray(ref))
        return ref.some(r => matchCard(DB[r.card_id] || {}, cond.filter, b, ctx));
      return matchCard(DB[ref.card_id] || {}, cond.filter, b, ctx);
    }

    case 'SourceIsSelf':       return ctx.source_iid && ctx.source_iid === ctx.self_iid;
    case 'SourceIsController': return ctx.source_pid === ctx.self_pid;
    case 'SourceIsOpponent':   return ctx.source_pid && ctx.source_pid !== ctx.self_pid;
    case 'BindingSet':         return !!ctx.bindings && ctx.bindings[cond.name] != null;

    default:
      trace(b, `T${b.turn_number}/warn unknown condition "${cond.cond}" -> false`);
      return false;
  }
}

function _compare(a, op, b) {
  switch (op) {
    case '>':  return a >  b;
    case '>=': return a >= b;
    case '<':  return a <  b;
    case '<=': return a <= b;
    case '==': return a === b;
    case '!=': return a !== b;
    default:   return false;
  }
}

function _findSelf(b, ctx) {
  if (!ctx.self_iid || !ctx.self_pid) return null;
  return findOnBoard(b, ctx.self_pid, ctx.self_iid);
}

// The lead name is the part before the subtitle separator. The publisher has
// used both " — " and ": " (the set was renamed wholesale in Aug 2026), so
// accept either, plus a comma.
function _leadName(s) {
  return String(s || '')
    .split(/ [—–-] |: |, /)[0]
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchTrigger(trigger, event, b, ctx) {
  if (!trigger || trigger.event !== event) return false;

  const by = trigger.by || 'any';
  switch (by) {
    case 'self':
      if (ctx.source_iid !== ctx.self_iid) return false;
      break;
    case 'controller':
      if (ctx.source_pid !== ctx.self_pid) return false;
      break;
    case 'opponent':
      if (!ctx.source_pid || ctx.source_pid === ctx.self_pid) return false;
      break;
    case 'host': {
      if (!ctx.source_iid || !ctx.self_iid) return false;
      const src = findOnBoard(b, ctx.source_pid, ctx.source_iid);
      if (!src?.equipped_gear?.some(g => g.iid === ctx.self_iid)) return false;
      break;
    }
    case 'any': /* no-op */ break;
    default: return false;
  }

  if (trigger.card) {
    const srcCard = ctx.source_card_id ? (DB[ctx.source_card_id] || {}) : {};
    if (!matchCard(srcCard, trigger.card, b, ctx)) return false;
  }

  return true;
}

module.exports = { evalExpr, evalCondition, matchTrigger };

});
define("lib/events.js", function(module, exports, require){
'use strict';

const P = require('./primitives');
const { DB, SCRIPTS } = require('./cards');
const { haltToWaiting } = require('./board');
const { evalExpr, evalCondition, matchTrigger } = require('./eval');
const { matchAffects, matchCard } = require('./filters');
const { resolveEffects } = require('./effects');
const { traceEventFired, traceListener } = require('./trace');

const SELF_KEYS = {
  OnPlay:       'onPlay',
  OnCall:       'onCall',
  OnFlip:       'onFlip',
  OnDefeated:   'onDefeated',
  OnSpent:      'onSpent',
};

function fireEvent(b, event, base_ctx, opts) {
  const baseCtx = { ...base_ctx, event };
  traceEventFired(b, event, baseCtx);

  const listeners = _listenerDescriptors(b);

  // ── Phase A: self-reaction ────────────────────────────────────────────────
  if (!opts?.skipSelf && baseCtx.source_card_id && baseCtx.source_pid) {
    const selfKey = SELF_KEYS[event];
    if (selfKey) {
      const script = SCRIPTS[baseCtx.source_card_id];
      const block  = script?.[selfKey];
      if (Array.isArray(block) && block.length > 0) {
        const ctx = _selfCtx(baseCtx);
        const res = resolveEffects(block, b, ctx);
        if (res.halted) {
          return _withResume(res, event, base_ctx, listeners, 0);
        }
      }
    }
  }

  // ── Phase B: listener scan ────────────────────────────────────────────────
  return _scanListeners(b, event, base_ctx, listeners, 0);
}

function _selfCtx(baseCtx) {
  return {
    ...baseCtx,
    self_pid:     baseCtx.source_pid,
    self_iid:     baseCtx.source_iid,
    self_card_id: baseCtx.source_card_id,
    bindings:     {},
  };
}

function _listenerDescriptors(b) {
  const out = [];
  for (const { pid, ref } of _enumerateInPlay(b)) {
    const script = SCRIPTS[ref.card_id];
    if (!script?.abilities) continue;
    for (let ai = 0; ai < script.abilities.length; ai++) {
      const a = script.abilities[ai];
      if (a.kind !== 'triggered' || !a.trigger) continue;
      out.push({ pid, iid: ref.iid, card_id: ref.card_id, ai });
    }
  }

  for (const badge of (b.badges || [])) out.push({ badge_id: badge.id });
  return out;
}

function _findInPlay(b, pid, iid) {
  for (const u of b[pid].zones.field) {
    if (u.iid === iid) return u;
    for (const g of (u.equipped_gear || [])) if (g.iid === iid) return g;
  }
  for (const l of b[pid].zones.legends) {
    if (l.face !== 'face_up') continue;
    if (l.iid === iid) return l;
    for (const g of (l.equipped_gear || [])) if (g.iid === iid) return g;
  }
  return null;
}

function _scanListeners(b, event, base_ctx, listeners, startIdx) {
  for (let i = startIdx; i < listeners.length; i++) {
    if (listeners[i].badge_id != null) {
      const res = _fireBadge(b, listeners[i].badge_id, event, base_ctx);
      if (res?.halted) return _withResume(res, event, base_ctx, listeners, i + 1);
      continue;
    }
    const { pid, iid, card_id, ai } = listeners[i];
    const ref = _findInPlay(b, pid, iid);
    if (!ref || ref.card_id !== card_id) continue;   // left play since the event fired
    const ability = SCRIPTS[card_id].abilities[ai];

    const ctx = {
      ...base_ctx,
      event,
      self_pid:     pid,
      self_iid:     iid,
      self_card_id: card_id,
      bindings:     {},
    };

    if (!matchTrigger(ability.trigger, event, b, ctx)) continue;
    const rl = ability.trigger.rate_limit;
    const scopeId = P.rateLimitScopeId(ability.trigger, ref);
    if (rl === 'first_per_turn' && P.hasTriggered(b, pid, scopeId, event)) {
      traceListener(b, event, pid, ref, 'skip:rate_limit'); continue;
    }

    if (ability.condition && !evalCondition(ability.condition, b, ctx)) {
      traceListener(b, event, pid, ref, 'skip:cond'); continue;
    }

    if (rl === 'first_per_turn') P.markTriggered(b, pid, scopeId, event);
    traceListener(b, event, pid, ref, 'fire');

    const res = resolveEffects(ability.effect || [], b, ctx);
    if (res.halted) {
      return _withResume(res, event, base_ctx, listeners, i + 1);
    }
  }
  return { halted: false };
}

function _fireBadge(b, badge_id, event, base_ctx) {
  const badge = (b.badges || []).find(x => x.id === badge_id);
  if (!badge || badge.trigger?.event !== event) return null;
  const ctx = {
    ...base_ctx, event,
    self_pid: badge.owner_pid, self_iid: null, self_card_id: badge.source_card_id,
    bindings: {},
  };
  if (!matchTrigger(badge.trigger, event, b, ctx)) return null;
  if (badge.condition && !evalCondition(badge.condition, b, ctx)) return null;

  b.badges = (b.badges || []).filter(x => x.id !== badge.id);
  traceListener(b, event, badge.owner_pid, { iid: null, card_id: badge.source_card_id }, 'fire:badge');
  const res = resolveEffects(badge.effect || [], b, ctx);
  return res.halted ? res : null;
}

function _withResume(haltedState, event, base_ctx, listeners, next_index) {
  return {
    ...haltedState,
    halted: true,
    resume_continuation: { event, base_ctx, listeners, next_index },
  };
}

function fireEventResume(haltedState, response, b) {
  const { resumeEffects } = require('./effects');
  const finish = resumeEffects(haltedState, response, b);
  if (finish.halted) {
    return {
      ...finish,
      halted: true,
      resume_continuation: haltedState.resume_continuation,
    };
  }

  const rc = haltedState.resume_continuation;
  if (!rc) return { halted: false };
  return _scanListeners(b, rc.event, rc.base_ctx, rc.listeners, rc.next_index);
}

function _enumerateInPlay(b) {
  const out = [];
  for (const pid of ['p1', 'p2']) {
    for (const u of b[pid].zones.field) {
      out.push({ pid, ref: u });
      for (const g of (u.equipped_gear || [])) out.push({ pid, ref: g });
    }
    for (const l of b[pid].zones.legends) {
      if (l.face !== 'face_up') continue;
      out.push({ pid, ref: l });
      for (const g of (l.equipped_gear || [])) out.push({ pid, ref: g });
    }
  }
  return out;
}

function _matchWhen(when, ctx) {
  if (!when) return true;
  if (when.during_fight !== undefined && !!ctx.during_fight !== !!when.during_fight) return false;
  if (when.role         !== undefined && ctx.role !== when.role) return false;
  if (when.vs_type      !== undefined && ctx.opp_type !== when.vs_type) return false;
  if (when.active_player !== undefined) {
    const expected = when.active_player === 'self' ? ctx.self_pid : P.opponent(ctx.self_pid);
    if (ctx.active_player !== expected) return false;
  }
  return true;
}

function applyStaticPower(b, pid, unit, ctx) {
  const base  = DB[unit.card_id]?.power || 0;
  let   power = base + (unit._temp_power || 0);
  let   mult  = 1;

  for (const g of (unit.equipped_gear || [])) {
    power += DB[g.card_id]?.power || 0;
  }

  const gate = {
    active_player: ctx?.active_player ?? b.active_player,
    during_fight:  ctx?.during_fight,
    role:          ctx?.role,
    opp_type:      ctx?.opp_type,
  };

  for (const e of (unit._temp_power_when || []))
    if (_matchWhen(e.when, { self_pid: pid, ...gate })) power += e.n;

  const unitBinding = { ...unit, _pid: pid };
  const script = SCRIPTS[unit.card_id];

  if (script?.statics) {
    const selfCtx = {
      self_pid: pid, self_iid: unit.iid, self_card_id: unit.card_id,
      bindings: {}, ...gate,
    };
    for (const s of script.statics) {
      if (s.kind === 'SelfPower'      && _matchWhen(s.when, selfCtx))
        power += evalExpr(s.expr, b, selfCtx);
      else if (s.kind === 'PowerMultiplier' && _matchWhen(s.when, selfCtx))
        mult *= s.factor;
    }
  }

  for (const { pid: srcPid, ref: srcRef } of _enumerateInPlay(b)) {
    const srcScript = SCRIPTS[srcRef.card_id];
    if (!srcScript?.statics) continue;
    const srcCtx = {
      self_pid: srcPid, self_iid: srcRef.iid, self_card_id: srcRef.card_id,
      bindings: {}, ...gate,
    };
    for (const s of srcScript.statics) {
      if (s.kind !== 'Aura') continue;
      if (!matchAffects(s.affects, unitBinding, srcPid, b, srcRef.iid)) continue;
      if (!_matchWhen(s.when, srcCtx)) continue;
      if (s.requires && !evalCondition(s.requires, b, srcCtx)) continue;
      power += evalExpr(s.expr, b, srcCtx);
    }
  }

  return Math.max(0, Math.floor(power * mult));
}

function effectiveKeywords(b, pid, unit) {
  const out = new Set((unit._temp_keywords || []).map(k => k.toUpperCase()));
  for (const e of (unit._until_keywords || [])) out.add(e.kw);

  const script = SCRIPTS[unit.card_id];
  if (script?.statics) {
    const selfCtx = {
      self_pid: pid, self_iid: unit.iid, self_card_id: unit.card_id,
      bindings: {},
    };
    for (const s of script.statics) {
      if (s.kind === 'SelfKeyword' && (!s.condition || evalCondition(s.condition, b, selfCtx)))
        out.add(String(s.keyword).toUpperCase());
    }
  }

  const unitBinding = { ...unit, _pid: pid };
  for (const { pid: srcPid, ref: srcRef } of _enumerateInPlay(b)) {
    const srcScript = SCRIPTS[srcRef.card_id];
    if (!srcScript?.statics) continue;
    const srcCtx = {
      self_pid: srcPid, self_iid: srcRef.iid, self_card_id: srcRef.card_id,
      bindings: {},
    };
    for (const s of srcScript.statics) {
      if (s.kind !== 'AuraKeyword') continue;
      if (!matchAffects(s.affects, unitBinding, srcPid, b, srcRef.iid)) continue;
      if (s.condition && !evalCondition(s.condition, b, srcCtx)) continue;
      out.add(String(s.keyword).toUpperCase());
    }
  }

  return [...out];
}

// True if `unit` auto-wins a fight against the card `oppCardId`, regardless of
// power (Johnny Silverhand vs CORPO). `vs` is a CardFilter on the opposing card.
function alwaysWinsFight(b, pid, unit, oppCardId) {
  const script = SCRIPTS[unit.card_id];
  if (!script?.statics || !oppCardId) return false;
  const oppCard = DB[oppCardId] || {};
  const selfCtx = {
    self_pid: pid, self_iid: unit.iid, self_card_id: unit.card_id,
    bindings: {},
  };
  for (const s of script.statics) {
    if (s.kind !== 'AlwaysWinsFight') continue;
    if (s.vs && !matchCard(oppCard, s.vs, b, selfCtx)) continue;
    if (s.condition && !evalCondition(s.condition, b, selfCtx)) continue;
    return true;
  }
  return false;
}

// Cost to play `legend` via GO SOLO — its printed cost plus any SoloCostTax
// statics in play. `side` on the static names whose Go Solo is taxed, seen from
// the taxing card's controller (default 'opponent' — Riot Shield taxes rivals).
function goSoloCost(b, pid, legend) {
  let cost = DB[legend.card_id]?.cost || 0;
  for (const { pid: srcPid, ref } of _enumerateInPlay(b)) {
    for (const s of (SCRIPTS[ref.card_id]?.statics || [])) {
      if (s.kind !== 'SoloCostTax') continue;
      const taxed = (s.side || 'opponent') === 'opponent' ? P.opponent(srcPid) : srcPid;
      if (taxed === pid) cost += s.amount || 0;
    }
  }
  if (legend._solo_discount) {
    const d = legend._solo_discount;
    cost = Math.max(d.min ?? 1, cost - (d.amount || 0));
  }
  return Math.max(0, cost);
}

// Calling a Legend costs 1 €$; a friendly LegendCallDiscount static reduces it
// (Panam Palmer — Strength Through Family makes the call free).
function legendCallCost(b, pid) {
  let cost = 1;
  for (const { pid: srcPid, ref } of _enumerateInPlay(b)) {
    if (srcPid !== pid) continue;
    for (const s of (SCRIPTS[ref.card_id]?.statics || [])) {
      if (s.kind !== 'LegendCallDiscount') continue;
      cost -= s.amount || 0;
    }
  }
  return Math.max(0, cost);
}

function fireOrHalt(b, event, ctx, defaultOwner, opts) {
  const r = fireEvent(b, event, ctx, opts);
  if (r?.halted) return haltToWaiting(b, 'resume_fire_event', r, defaultOwner);
  return null;
}

function fireEventChain(b, events, ctx, defaultOwner, opts) {
  for (const event of events) {
    const w = fireOrHalt(b, event, ctx, defaultOwner, opts);
    if (w) return w;
  }
  return null;
}

module.exports = {
  fireEvent,
  fireEventResume,
  fireOrHalt,
  fireEventChain,
  applyStaticPower,
  effectiveKeywords,
  alwaysWinsFight,
  goSoloCost,
  legendCallCost,
};

});
define("lib/filters.js", function(module, exports, require){
'use strict';

const { DB, SCRIPTS } = require('./cards');
const { hasFaction, findHostOfGear } = require('./primitives');
const _eval = () => require('./eval');

function matchCard(card, filter, b, ctx) {
  if (!filter) return true;

  if (filter.color   !== undefined && card.color?.toLowerCase() !== filter.color.toLowerCase()) return false;
  if (filter.type     !== undefined && card.type  !== filter.type) return false;
  if (filter.type_in  !== undefined && !filter.type_in.includes(card.type)) return false;
  if (filter.type_not !== undefined && card.type === filter.type_not) return false;
  if (filter.type_eq  !== undefined) {
    let t = filter.type_eq;
    if (b && ctx && typeof t === 'object' && t !== null) t = _eval().evalExpr(t, b, ctx);
    if (card.type !== t) return false;
  }
  if (filter.faction !== undefined && !hasFaction(card, filter.faction)) return false;
  if (filter.subtype_has !== undefined) {
    const subs = (card.subtype || '').split(', ').map(s => s.trim());
    if (!subs.includes(filter.subtype_has)) return false;
  }
  if (filter.cost_lte !== undefined) {
    let lte = filter.cost_lte;
    if (b && ctx && typeof lte === 'object' && lte !== null) lte = _eval().evalExpr(lte, b, ctx);
    if ((card.cost ?? Infinity) > lte) return false;
  }
  if (filter.cost_eq  !== undefined) {
    let eq = filter.cost_eq;
    if (b && ctx && typeof eq === 'object' && eq !== null)
      eq = _eval().evalExpr(eq, b, ctx);
    if (card.cost !== eq) return false;
  }
  if (filter.cost_in  !== undefined) {
    let arr = filter.cost_in;
    if (b && ctx && typeof arr === 'object' && !Array.isArray(arr)) arr = _eval().evalExpr(arr, b, ctx);
    if (Array.isArray(arr) && !arr.includes(card.cost)) return false;
  }
  if (filter.has_keyword !== undefined) {
    const want = String(filter.has_keyword).toUpperCase();
    const statics = SCRIPTS[card.number]?.statics || [];
    if (!statics.some(st => st.kind === 'SelfKeyword' &&
                            String(st.keyword).toUpperCase() === want)) return false;
  }
  if (filter.any_of !== undefined)
    return filter.any_of.some(f => matchCard(card, f, b, ctx));

  return true;
}

function _refPower(ref, card, b, ctx) {
  if (b && ref._pid && b[ref._pid]) {
    const z = b[ref._pid].zones;
    if (z.field.some(u => u.iid === ref.iid) || z.legends.some(l => l.iid === ref.iid)) {
      const { applyStaticPower } = require('./events');
      return applyStaticPower(b, ref._pid, ref, ctx, DB, SCRIPTS);
    }
  }
  return card.power;
}

function matchFilter(ref, filter, b, ctx) {
  if (!filter) return true;
  const card = DB[ref.card_id] || {};

  if (filter.exclude_self === true && ref.iid === ctx?.self_iid) return false;
  if (filter.exclude_binding !== undefined) {
    const other = ctx?.bindings?.[filter.exclude_binding];
    if (other && other.iid === ref.iid) return false;
  }
  if (filter.opposite_side_of !== undefined) {
    const other = ctx?.bindings?.[filter.opposite_side_of];
    if (!other || !other._pid || other._pid === ref._pid) return false;
  }
  if (filter.in_binding !== undefined) {
    const bound = ctx?.bindings?.[filter.in_binding];
    const list = Array.isArray(bound) ? bound : bound ? [bound] : [];
    if (!list.some(r => r.iid === ref.iid)) return false;
  }
  if (!matchCard(card, filter, b, ctx)) return false;

  if (filter.power_lte !== undefined || filter.power_gte !== undefined || filter.power_eq !== undefined) {
    const pow = _refPower(ref, card, b, ctx);
    if (filter.power_lte !== undefined) {
      let lte = filter.power_lte;
      if (b && ctx && typeof lte === 'object' && lte !== null) lte = _eval().evalExpr(lte, b, ctx);
      if ((pow ?? Infinity) > lte) return false;
    }
    if (filter.power_gte !== undefined && (pow ?? -Infinity) < filter.power_gte) return false;
    if (filter.power_eq  !== undefined) {
      let eq = filter.power_eq;
      if (b && ctx && typeof eq === 'object' && eq !== null) eq = _eval().evalExpr(eq, b, ctx);
      if (pow !== eq) return false;
    }
  }

  if (filter.power_lt_friendly_max === true) {
    if (!b) return false;
    const { applyStaticPower } = require('./events');
    const refPow = applyStaticPower(b, ref._pid, ref, ctx, DB, SCRIPTS);
    let max = -Infinity;
    for (const u of b[ctx.self_pid].zones.field) {
      const p = applyStaticPower(b, ctx.self_pid, u, ctx, DB, SCRIPTS);
      if (p > max) max = p;
    }
    if (refPow >= max) return false;
  }

  if (filter.power_is_lowest === true) {
    if (!b || !ref._pid) return false;
    const { applyStaticPower } = require('./events');
    const refPow = applyStaticPower(b, ref._pid, ref, ctx, DB, SCRIPTS);
    for (const u of b[ref._pid].zones.field) {
      const p = applyStaticPower(b, ref._pid, u, ctx, DB, SCRIPTS);
      if (p < refPow) return false;
    }
  }

  if (filter.state !== undefined && ref.state !== filter.state) return false;

  if (filter.has_equipped_gear !== undefined) {
    const has = (ref.equipped_gear || []).length > 0;
    if (has !== !!filter.has_equipped_gear) return false;
  }
  if (filter.gear_count !== undefined) {
    if ((ref.equipped_gear || []).length !== filter.gear_count) return false;
  }
  if (filter.value !== undefined) {
    let targetVal = filter.value;
    if (b && ctx && typeof targetVal === 'object' && targetVal !== null && !Array.isArray(targetVal))
      targetVal = _eval().evalExpr(targetVal, b, ctx);
    if (Array.isArray(targetVal)) {
      if (!targetVal.includes(ref.value)) return false;
    } else {
      if (ref.value !== targetVal) return false;
    }
  }
  if (filter.value_not_in !== undefined) {
    let arr = filter.value_not_in;
    if (b && ctx && typeof arr === 'object' && !Array.isArray(arr)) arr = _eval().evalExpr(arr, b, ctx);
    if (Array.isArray(arr) && arr.includes(ref.value)) return false;
  }
  if (filter.value_gte !== undefined && (ref.value ?? -Infinity) < filter.value_gte) return false;
  if (filter.value_lte !== undefined && (ref.value ??  Infinity) > filter.value_lte) return false;

  if (filter.value_parity !== undefined) {
    if (typeof ref.value !== 'number') return false;
    if ((ref.value % 2 === 0 ? 'even' : 'odd') !== filter.value_parity) return false;
  }

  if (filter.value_eq_sides === true) {
    if (ref.value === undefined || ref.sides === undefined) return false;
    if (ref.value !== ref.sides) return false;
  }

  if (filter.sides !== undefined) {
    let targetSides = filter.sides;
    if (b && ctx && typeof targetSides === 'object' && targetSides !== null && !Array.isArray(targetSides))
      targetSides = _eval().evalExpr(targetSides, b, ctx);
    if (Array.isArray(targetSides)) {
      if (!targetSides.includes(ref.sides)) return false;
    } else {
      if (ref.sides !== targetSides) return false;
    }
  }
  return true;
}

function matchAffects(affects, candidate, sourcePid, b, srcIid) {
  if (!affects) return true;
  if (affects.is === 'equipped_host') {
    if (!srcIid) return false;
    const host = findHostOfGear(b, sourcePid, srcIid);
    return !!host && host.iid === candidate.iid;
  }
  if (affects.exclude_self === true && candidate.iid === srcIid) return false;
  if (affects.side === 'friendly' && candidate._pid !== sourcePid) return false;
  if (affects.side === 'opponent' && candidate._pid === sourcePid) return false;
  if (affects.filter) {
    const card = DB[candidate.card_id] || {};
    if (!matchCard(card, affects.filter, b, null)) return false;
  }
  return true;
}

module.exports = { matchCard, matchFilter, matchAffects };

});
define("lib/primitives.js", function(module, exports, require){
'use strict';

const { trace } = require('./trace');

const opponent    = pid => (pid === 'p1' ? 'p2' : 'p1');
const streetCred  = p   => p.zones.gigs.reduce((s, d) => s + d.value, 0);

function rlKey(scopeIid, event) { return `${scopeIid}::${event}`; }

function rateLimitScopeId(trigger, ref) {
  switch (trigger.rate_limit_scope) {
    case 'iid':        return ref.iid;
    case 'card_id':    return ref.card_id;
    case 'controller': return `__controller__:${ref.card_id}`;
    default:           return undefined;
  }
}

function findOnBoard(b, pid, iid) {
  return b[pid].zones.field.find(u => u.iid === iid) ||
         b[pid].zones.legends.find(l => l.iid === iid) || null;
}

function findHostOfGear(b, pid, gearIid) {
  for (const host of [...b[pid].zones.field, ...b[pid].zones.legends]) {
    if ((host.equipped_gear || []).some(g => g.iid === gearIid)) return host;
  }
  return null;
}

// A gear piece by iid, wherever it is equipped — lets a gear resolve `from_self`
// (findOnBoard only walks field + legends).
function findEquippedGear(b, pid, gearIid) {
  for (const host of [...b[pid].zones.field, ...b[pid].zones.legends]) {
    const g = (host.equipped_gear || []).find(x => x.iid === gearIid);
    if (g) return g;
  }
  return null;
}

function hasFaction(card, faction) {
  return (card.subtype || '').split(', ').map(s => s.trim()).includes(faction);
}

function readyAll(b, pid) {
  const { effectiveKeywords } = require('./events');
  const p = b[pid];
  p.zones.legends.forEach(l => l.state = 'ready');
  p.zones.eddies.forEach(e  => e.state = 'ready');
  p.zones.field.forEach(u   => {
    if (!effectiveKeywords(b, pid, u).includes('CANNOT_READY')) u.state = 'ready';
    delete u._temp_power;
    delete u._temp_power_when;
    delete u._temp_keywords;
    delete u._steal_mod;
  });
  p.tapped = [];
}


function spendTapped(p, amount) {

  const stillReady = p.tapped.filter(iid =>
    p.zones.eddies.some(e => e.iid === iid && e.state === 'ready') ||
    p.zones.legends.some(l => l.iid === iid && l.state === 'ready'));
  if (stillReady.length < amount)
    throw new Error(`Need ${amount} tapped resource(s) — currently ${stillReady.length} tapped`);
  const toSpend = stillReady.slice(0, amount);
  const spentLegends = [];
  for (const iid of toSpend) {
    const e = p.zones.eddies.find(x => x.iid === iid);
    if (e) { e.state = 'spent'; continue; }
    const l = p.zones.legends.find(x => x.iid === iid);
    if (l) { l.state = 'spent'; spentLegends.push(l); }
  }
  p.tapped = [];
  return spentLegends;
}


function legendSpendable(l) {
  const { DB } = require('./cards');
  return l.face !== 'face_up' || !!DB[l.card_id]?.eddie;
}

function readyPool(p, excludeIid = null) {
  const ready = c => c.state === 'ready' && (excludeIid == null || c.iid !== excludeIid);
  return p.zones.eddies.filter(ready).length +
         p.zones.legends.filter(l => ready(l) && legendSpendable(l)).length;
}

function spendEddies(p, amount, excludeIid = null) {
  const ready = c => c.state === 'ready' && (excludeIid == null || c.iid !== excludeIid);
  if (readyPool(p, excludeIid) < amount) return false;
  let rem = amount;
  const spentLegends = [];
  for (const e of p.zones.eddies)  { if (!rem) break; if (ready(e)) { e.state = 'spent'; rem--; } }
  for (const l of p.zones.legends) {
    if (!rem) break;
    if (ready(l) && legendSpendable(l)) { l.state = 'spent'; rem--; spentLegends.push(l); }
  }
  return spentLegends;
}

function hasTriggered(b, pid, scopeIid, event) {
  return !!(b.rate_limits[pid]?.[rlKey(scopeIid, event)]);
}

function markTriggered(b, pid, scopeIid, event) {
  b.rate_limits[pid] = b.rate_limits[pid] || {};
  b.rate_limits[pid][rlKey(scopeIid, event)] = true;
}

function findGigOwner(b, iid) {
  if (b.p1.zones.gigs.some(g => g.iid === iid)) return 'p1';
  if (b.p2.zones.gigs.some(g => g.iid === iid)) return 'p2';
  return null;
}

function _mutateGig(b, iid, fn, label) {
  const pid = findGigOwner(b, iid);
  if (!pid) { trace(b, `T${b.turn_number}/warn gig #${iid} not found for ${label}`); return null; }
  const d = b[pid].zones.gigs.find(g => g.iid === iid);
  const prev = d.value;
  const next = fn(prev);
  // A Gig only takes values on its own faces, and never the value it already
  // has — anything else and the effect fails, leaving the die untouched.
  if (next < 1 || next > d.sides || next === prev) {
    trace(b, `T${b.turn_number}/gig ${pid}#${iid} ${label} failed (${prev}->${next} on d${d.sides})`);
    return { pid, die: d, prev };
  }
  d.value = next;
  trace(b, `T${b.turn_number}/gig ${pid}#${iid} ${label} ${prev}->${d.value}d${d.sides}`);
  return { pid, die: d, prev };
}

function increaseGig(b, iid, n) { return _mutateGig(b, iid, v => v + n, `+${n}`); }
function decreaseGig(b, iid, n) { return _mutateGig(b, iid, v => v - n, `-${n}`); }
function adjustGig  (b, iid, d) { return _mutateGig(b, iid, v => v + d, `adj${d}`); }
function setGigValue(b, iid, v) { return _mutateGig(b, iid, _ => v,     `set=${v}`); }

// Only a draw decks you out — milling and searching move or reveal cards
// without drawing them, so they never trigger this.
function draw(b, pid, n = 1) {
  for (let i = 0; i < n; i++) {
    if (b[pid].zones.deck.length === 0) {
      if (!b.winner) {
        b.winner = opponent(pid);
        trace(b, `T${b.turn_number}/deckout ${pid} drew from an empty deck`);
      }
      return;
    }
    b[pid].zones.hand.push(b[pid].zones.deck.shift());
  }
}

function discardHandTop(b, pid, n = 1) {
  for (let i = 0; i < n && b[pid].zones.hand.length > 0; i++)
    b[pid].zones.trash.push(b[pid].zones.hand.pop());
}

function discardHandIid(b, pid, iid) {
  const idx = b[pid].zones.hand.findIndex(r => r.iid === iid);
  if (idx !== -1) b[pid].zones.trash.push(b[pid].zones.hand.splice(idx, 1)[0]);
}

function mill(b, pid, n = 1) {
  const milled = [];
  for (let i = 0; i < n && b[pid].zones.deck.length > 0; i++) {
    const ref = b[pid].zones.deck.shift();
    b[pid].zones.trash.push(ref);
    milled.push(ref);
  }
  return milled;
}

function recoverIid(b, pid, iid) {
  const idx = b[pid].zones.trash.findIndex(r => r.iid === iid);
  if (idx === -1) return null;
  const [card] = b[pid].zones.trash.splice(idx, 1);
  b[pid].zones.hand.push(card);
  return card;
}

function spendAsset(b, pid, iid) {
  const u = findOnBoard(b, pid, iid);
  if (u) u.state = 'spent';
}

function readyAsset(b, pid, iid) {
  const u = findOnBoard(b, pid, iid);
  if (u) u.state = 'ready';
}

// `when` (a WhenSpec) makes the bonus conditional — it lands in a parallel list
// that applyStaticPower gates per power read, instead of the flat _temp_power.
function addTempPower(b, pid, iid, n, when) {
  const u = findOnBoard(b, pid, iid);
  if (!u) return;
  if (when) (u._temp_power_when = u._temp_power_when || []).push({ n, when });
  else u._temp_power = (u._temp_power || 0) + n;
}

function grantTempKeyword(b, pid, iid, keyword, until) {
  const u = findOnBoard(b, pid, iid);
  if (!u) return;
  const kw = String(keyword).toUpperCase();
  if (until && until.pid && typeof until.turn === 'number') {
    u._until_keywords = u._until_keywords || [];
    if (!u._until_keywords.some(e => e.kw === kw && e.until_pid === until.pid && e.until_turn === until.turn))
      u._until_keywords.push({ kw, until_pid: until.pid, until_turn: until.turn });
    return;
  }
  u._temp_keywords = u._temp_keywords || [];
  if (!u._temp_keywords.includes(kw)) u._temp_keywords.push(kw);
}

function clearExpiredUntilKeywords(b, pid) {
  const turn = b.turn_number;
  if (b._steal_power_limits) {
    b._steal_power_limits = b._steal_power_limits
      .filter(e => !(e.until_pid === pid && turn >= e.until_turn));
    if (b._steal_power_limits.length === 0) delete b._steal_power_limits;
  }
  for (const ownerPid of ['p1', 'p2']) {
    for (const u of [...b[ownerPid].zones.field, ...b[ownerPid].zones.legends]) {
      if (!u._until_keywords) continue;
      u._until_keywords = u._until_keywords.filter(e => !(e.until_pid === pid && turn >= e.until_turn));
      if (u._until_keywords.length === 0) delete u._until_keywords;
    }
  }
}

function scheduleDefeat(b, pid, iid, sourceCardId, condition) {
  if (!b.scheduled_effects.some(e => e.kind === 'defeat_eot' && e.iid === iid))
    b.scheduled_effects.push({ kind: 'defeat_eot', pid, iid, source_card_id: sourceCardId || null, condition: condition || null });
}

function _pushWithGear(b, pid, card, dest) {
  for (const g of (card.equipped_gear || []))
    b[pid].zones[dest].push({ iid: g.iid, card_id: g.card_id });
  b[pid].zones[dest].push({ iid: card.iid, card_id: card.card_id });
}

function _relocateFromField(b, pid, iid, destZone) {
  const idx = b[pid].zones.field.findIndex(u => u.iid === iid);
  if (idx === -1) return null;
  const [u] = b[pid].zones.field.splice(idx, 1);
  _pushWithGear(b, pid, u, u.from_solo ? 'removed' : destZone);
  return u;
}

function returnToHand(b, pid, iid)        { _relocateFromField(b, pid, iid, 'hand'); }
function bottomDeckFromField(b, pid, iid) { _relocateFromField(b, pid, iid, 'deck'); }
function defeatUnit(b, pid, iid)          { return _relocateFromField(b, pid, iid, 'trash'); }

function removeFromGame(b, pid, iid) {
  for (const zone of ['field', 'hand', 'legends', 'eddies']) {
    const idx = b[pid].zones[zone].findIndex(c => c.iid === iid);
    if (idx !== -1) {
      const [card] = b[pid].zones[zone].splice(idx, 1);
      _pushWithGear(b, pid, card, 'removed');
      return;
    }
  }
}

function defeatGear(b, pid, gearIid) {
  const host = findHostOfGear(b, pid, gearIid);
  if (!host) return;
  const idx = host.equipped_gear.findIndex(g => g.iid === gearIid);
  if (idx === -1) return;
  const [g] = host.equipped_gear.splice(idx, 1);
  b[pid].zones.trash.push({ iid: g.iid, card_id: g.card_id });
}

function equipGear(b, pid, gearRef, targetIid) {
  const target = b[pid].zones.field.find(u => u.iid === targetIid) ||
                 b[pid].zones.legends.find(l => l.iid === targetIid && l.face === 'face_up');
  if (!target) return false;
  target.equipped_gear = target.equipped_gear || [];
  target.equipped_gear.push({ iid: gearRef.iid, card_id: gearRef.card_id });
  return true;
}

function transferGig(b, gigIid, toPid) {
  const fromPid = findGigOwner(b, gigIid);
  if (!fromPid || fromPid === toPid) return null;
  const idx = b[fromPid].zones.gigs.findIndex(g => g.iid === gigIid);
  const [g] = b[fromPid].zones.gigs.splice(idx, 1);
  b[toPid].zones.gigs.push(g);
  return g;
}

function countBoardRefs(b) {
  let n = 0;
  for (const pid of ['p1', 'p2']) {
    const z = b[pid].zones;
    for (const zone of ['hand', 'deck', 'trash', 'removed', 'eddies', 'fixer', 'gigs'])
      n += (z[zone] || []).length;
    for (const u of z.field)   n += 1 + (u.equipped_gear || []).length;
    for (const l of z.legends) n += 1 + (l.equipped_gear || []).length;
  }
  return n;
}

function clearTransients(b) {
  for (const pid of ['p1', 'p2']) {
    for (const u of [...b[pid].zones.field, ...b[pid].zones.legends]) {
      delete u._temp_power;
      delete u._temp_power_when;
      delete u._temp_keywords;
      delete u._peeked;
      delete u._combat_this_turn;
      delete u._stole_gig_this_turn;
      delete u._steal_mod;
      delete u._solo_discount;

      if (u._must_attack_on !== undefined && b.turn_number >= u._must_attack_on) delete u._must_attack_on;
    }
    delete b[pid]._played_program_this_turn;
  }
  delete b._next_play_discount;
  delete b._fight_shield;
  delete b._pending_defeats;
  delete b._pending_steal;
  delete b._steal_pending;
  delete b.badges;
}

function recordTurnEndAndCheckOvertime(b) {
  const ap = b[b.active_player];
  ap._skipped_gig_last_turn = !ap.took_gig_this_turn;
  if (!b.overtime &&
      b.p1._skipped_gig_last_turn === true &&
      b.p2._skipped_gig_last_turn === true) {
    b.overtime = true;
  }
}

module.exports = {
  opponent, streetCred, findOnBoard, findHostOfGear, findEquippedGear,
  hasFaction,
  readyAll, spendTapped, draw, spendEddies, readyPool, legendSpendable,
  hasTriggered, markTriggered, rateLimitScopeId,
  increaseGig, decreaseGig, adjustGig, setGigValue, transferGig, findGigOwner,
  discardHandTop, discardHandIid, mill, recoverIid,
  spendAsset, readyAsset, addTempPower, grantTempKeyword, clearExpiredUntilKeywords, scheduleDefeat,
  returnToHand, bottomDeckFromField, removeFromGame,
  defeatUnit, defeatGear, equipGear,
  countBoardRefs,
  clearTransients,
  recordTurnEndAndCheckOvertime,
};

});
define("lib/rng.js", function(module, exports, require){
'use strict';

function randFloat(b, tag) {
  const map = b?._rngMap;
  if (map && tag in map) return map[tag];
  let v;
  if (b?._rngState !== undefined) {
    b._rngState = (b._rngState + 0x6D2B79F5) | 0;
    let t = Math.imul(b._rngState ^ b._rngState >>> 15, 1 | b._rngState);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    v = ((t ^ t >>> 14) >>> 0) / 4294967296;
  } else {
    v = Math.random();
  }
  if (map && tag !== undefined) map[tag] = v;
  return v;
}

function shuffle(b, arr) {
  const a = [...arr];
  const seq = b ? b._rng_seq++ : undefined;
  for (let i = a.length - 1; i > 0; i--) {
    const j = 0 | randFloat(b, seq !== undefined ? `s${seq}.${i}` : undefined) * (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

module.exports = { randFloat, shuffle };

});
define("lib/rules.js", function(module, exports, require){
'use strict';

const { act, def } = require('./board');
const { effectiveKeywords } = require('./events');
const { WIN_GIG_COUNT } = require('./constants');

function canUnitAttack(u, b, pid) {
  if (u.state !== 'ready') return false;
  const kw = effectiveKeywords(b, pid, u);
  if (kw.includes('CANNOT_ATTACK')) return false;
  if (u.entered_play_turn === b.turn_number) {
    if (kw.includes('NO_HASTE')) return false;
    if (!kw.includes('GO_SOLO') && !kw.includes('HASTE_VS_SPENT') && !kw.includes('ADRENALINE') &&
        !kw.includes('HASTE_VS_GIGS')) return false;
  }
  return true;
}

function attackableUnits(b) {
  return act(b).zones.field.filter(u => canUnitAttack(u, b, b.active_player));
}

function legalAttackTargets(b, u, pid) {
  const kw = effectiveKeywords(b, pid, u);
  const enteredThisTurn = u.entered_play_turn === b.turn_number;
  const dpid = b.active_player === 'p1' ? 'p2' : 'p1';
  let unit_iids = def(b).zones.field.filter(x => x.state === 'spent').map(x => x.iid);
  if (kw.includes('ATTACK_READY_UNITS'))
    unit_iids = unit_iids.concat(def(b).zones.field
      .filter(x => x.state === 'ready')
      .map(x => x.iid));
  else if (kw.includes('ATTACK_READY_BLOCKERS'))
    unit_iids = unit_iids.concat(def(b).zones.field
      .filter(x => x.state === 'ready' && hasBlocker(x, b, dpid))
      .map(x => x.iid));
  let gigs = !kw.includes('CANNOT_ATTACK_GIGS');
  if (enteredThisTurn) {
    if (kw.includes('HASTE_VS_SPENT')) gigs = false;
    if (kw.includes('HASTE_VS_GIGS') &&
        !kw.includes('GO_SOLO') && !kw.includes('ADRENALINE') && !kw.includes('HASTE_VS_SPENT'))
      unit_iids = [];
  }
  return { gigs, unit_iids };
}

function hasAttackTarget(b, u, pid) {
  const t = legalAttackTargets(b, u, pid);
  return t.gigs || t.unit_iids.length > 0;
}

function hasBlocker(u, b, pid) {
  return effectiveKeywords(b, pid, u).includes('BLOCKER');
}


function checkWin(b) {
  if (b.overtime) {
    const p1 = b.p1.zones.gigs.length, p2 = b.p2.zones.gigs.length, t = p1 + p2;
    if (p1 > t / 2) return 'p1';
    if (p2 > t / 2) return 'p2';
    return null;
  }
  if (b[b.active_player].zones.gigs.length >= WIN_GIG_COUNT) return b.active_player;
  return null;
}

module.exports = {
  canUnitAttack, attackableUnits, hasBlocker,
  legalAttackTargets, hasAttackTarget,
  checkWin,
};

});
define("lib/select.js", function(module, exports, require){
'use strict';

const P = require('./primitives');
const { DB } = require('./cards');
const { evalExpr } = require('./eval');
const { matchFilter } = require('./filters');

function _bindingOf(ref, pid) { return { ...ref, _pid: ref._pid ?? pid }; }

function _sideOf(target, ctx) {
  return target.side === 'opponent' ? P.opponent(ctx.self_pid) : ctx.self_pid;
}

function _defaultZone(type) {
  switch (type) {
    case 'Gig':     return 'gigs';
    case 'Unit':    return 'field';
    case 'Legend':  return 'legends';
    case 'Gear':    return 'equipped';
    default:        return null;
  }
}

function _candidates(b, pid, target, ctx) {
  const zone = target.zone || _defaultZone(target.type);
  const sides = target.side === 'both' ? ['p1', 'p2'] : [pid];
  let pool = [];
  for (const sidePid of sides) {
    let sub;
    if (zone === 'equipped') {
      sub = [];
      let hosts = [...b[sidePid].zones.field, ...b[sidePid].zones.legends];
      if (target.equipped_to?.from_self) hosts = hosts.filter(h => h.iid === ctx.self_iid);
      for (const host of hosts)
        for (const g of (host.equipped_gear || [])) sub.push({ ...g, _host_iid: host.iid, _pid: sidePid });
    } else if (zone === 'in_play') {
      sub = [
        ...b[sidePid].zones.field.map(r => ({ ...r, _pid: sidePid })),
        ...b[sidePid].zones.legends.filter(l => l.face === 'face_up').map(r => ({ ...r, _pid: sidePid })),
      ];
    } else if (zone === 'hand_or_trash') {
      sub = [
        ...b[sidePid].zones.hand.map(r => ({ ...r, _pid: sidePid })),
        ...(b[sidePid].zones.trash || []).map(r => ({ ...r, _pid: sidePid })),
      ];
    } else {
      sub = (b[sidePid].zones[zone] || []).map(r => ({ ...r, _pid: sidePid }));
    }
    pool.push(...sub);
  }

  const MIXED_ZONES = new Set(['hand', 'trash', 'deck', 'hand_or_trash']);
  if (target.type && target.type !== 'CardRef' && MIXED_ZONES.has(zone)) {
    pool = pool.filter(ref => {
      const c = DB?.[ref.card_id];
      return c?.type === target.type;
    });
  }
  if (target.type === 'Legend') {
    pool = pool.filter(l => (target.face ? l.face === target.face : true));
  }
  if (target.filter) pool = pool.filter(c => matchFilter(c, target.filter, b, ctx));
  return { pool, zone };
}

function _sortAuto(pool, target, ctx) {
  const hint = target.auto || 'first';
  const byCost = (a, z) => (DB[a.card_id]?.cost ?? 0) - (DB[z.card_id]?.cost ?? 0);
  const byPow  = (a, z) => (DB[a.card_id]?.power ?? 0) - (DB[z.card_id]?.power ?? 0);
  switch (hint) {
    case 'cheapest':      return [...pool].sort(byCost);
    case 'highest_value': return [...pool].sort((a, z) => z.value - a.value);
    case 'lowest_value':  return [...pool].sort((a, z) => a.value - z.value);
    case 'highest_power': return [...pool].sort((a, z) => byPow(z, a));
    case 'lowest_power':  return [...pool].sort(byPow);
    case 'first':
    default:              return pool;
  }
}

function _choiceKind(type, zone) {
  if (type === 'Gig') return 'choose_gig';
  if (zone === 'in_play')       return 'choose_in_play';
  if (zone === 'hand_or_trash') return 'choose_card_in_hand_or_trash';
  if (zone === 'hand')          return 'choose_card_in_hand';
  if (zone === 'trash')  return 'choose_card_in_trash';
  if (zone === 'deck')   return 'choose_card_in_deck';
  if (type === 'Gear')   return 'choose_gear';
  if (type === 'Legend') return 'choose_legend';
  return 'choose_unit';
}

function _describeAutoPick(target, picked, ctx, zone) {
  const sourceName = DB?.[ctx.self_card_id]?.name || ctx.self_card_id || '?';
  const targetName = DB?.[picked.card_id]?.name   || picked.card_id   || '?';
  const sidePrefix = target.side === 'opponent' ? 'rival ' : '';
  const kind       = _choiceKind(target.type, zone);
  let what;
  switch (kind) {
    case 'choose_gig':           what = `d${picked.sides} gig`;                  break;
    case 'choose_unit':          what = `${targetName} unit`;                    break;
    case 'choose_legend':        what = 'face-down legend';                      break;
    case 'choose_gear':          what = `${targetName} gear`;                    break;
    case 'choose_card_in_hand':          what = `${targetName} in hand`;          break;
    case 'choose_card_in_trash':         what = `${targetName} in trash`;         break;
    case 'choose_card_in_deck':          what = `${targetName} in deck`;          break;
    case 'choose_card_in_hand_or_trash': what = `${targetName} in hand/trash`;   break;
    default:                     what = targetName;                              break;
  }
  return `${sourceName}: ${sidePrefix}${what} autopicked`;
}

function _describeFilter(filter) {
  if (!filter) return 'card';
  const parts = [];
  const type = filter.type || (filter.type_in ? filter.type_in.join('/') : null);
  parts.push(type || 'card');
  if (filter.cost_lte !== undefined)  parts.push(`costing ${filter.cost_lte} or less`);
  if (filter.cost_eq  !== undefined && typeof filter.cost_eq !== 'object') parts.push(`costing ${filter.cost_eq}`);
  if (filter.power_gte !== undefined) parts.push(`power ${filter.power_gte}+`);
  if (filter.power_lte !== undefined) parts.push(`power ${filter.power_lte} or less`);
  if (filter.faction)     parts.push(`(${filter.faction})`);
  if (filter.subtype_has) parts.push(`(${filter.subtype_has})`);
  if (filter.color)       parts.push(`(${filter.color})`);
  return parts.join(' ');
}

function selectTarget(target, b, ctx, bind) {
  const pid = _sideOf(target, ctx);
  const { pool, zone } = _candidates(b, pid, target, ctx);

  if (pool.length === 0) return target.optional ? { kind: 'skip' } : { kind: 'empty' };

  const quantifier = target.quantifier || 'one';

  if (quantifier === 'all') {
    return { kind: 'bind', value: pool.map(r => _bindingOf(r, pid)) };
  }

  if (quantifier === 'upto_n') {
    const n = Math.min(pool.length, evalExpr(target.n, b, ctx));
    if (target.chooser === 'controller' && n > 0 && pool.length >= 1) { /* fork patch: up-to always player choice, even pool==n (Pepe) */

      const kindMulti = (target.type === 'Unit' && zone === 'field') || (target.type === 'Legend' && zone === 'legends')
        ? 'choose_units' : null;
      if (kindMulti) {
        return {
          kind: 'halt',
          choice_needed: {
            kind:           kindMulti,
            zone,
            bind_to:        bind,
            bind_pid:       pid,
            chooser_pid:    ctx.self_pid,
            prompt:         target.prompt || `Choose up to ${n} ${target.type.toLowerCase()}s`,
            available_iids: pool.map(r => r.iid),
            take_up_to:     n,
            optional:       !!target.optional,
            source_card_id: ctx?.self_card_id,
            source_pid:     ctx?.self_pid,
          },
        };
      }
    }
    const sorted = _sortAuto(pool, target, ctx);
    return { kind: 'bind', value: sorted.slice(0, n).map(r => _bindingOf(r, pid)) };
  }


  const chooser = target.chooser || 'auto';
  const askAnyway = target.optional && target.side === 'both';
  if (chooser === 'auto' || (pool.length === 1 && !askAnyway)) {
    const sorted = _sortAuto(pool, target, ctx);
    const picked = sorted[0];

    if (chooser === 'controller' && pool.length === 1) {
      b._auto_picks = b._auto_picks || [];
      b._auto_picks.push({ pid: ctx.self_pid, desc: _describeAutoPick(target, picked, ctx, zone) });
    }

    return { kind: 'bind', value: _bindingOf(picked, pid) };
  }

  const chooserPid = chooser === 'opponent'
    ? (ctx.self_pid === 'p1' ? 'p2' : 'p1')
    : ctx.self_pid;

  const kind = _choiceKind(target.type, zone);
  return {
    kind: 'halt',
    choice_needed: {
      kind,
      bind_to:     bind,
      bind_pid:    pid,
      chooser_pid: chooserPid,
      prompt:      target.prompt || `Choose a ${target.type.toLowerCase()}`,
      available_iids: pool.map(r => r.iid),
      optional:    !!target.optional,
      source_card_id: ctx?.self_card_id,
      source_pid:     ctx?.self_pid,
    },
  };
}

function resolveTarget(target, b, ctx) {
  if (!target) return { ok: true, value: null };

  let bind = target.bind;
  if (!bind) {
    if (!ctx._auto_binds) ctx._auto_binds = {};
    const _k = JSON.stringify(target);
    bind = ctx._auto_binds[_k];
    if (!bind) {
      ctx._auto_bind_seq = (ctx._auto_bind_seq || 0) + 1;
      bind = '__auto_' + ctx._auto_bind_seq;
      ctx._auto_binds[_k] = bind;
    }
  }

  if (target.from_self) {
    const u = P.findOnBoard(b, ctx.self_pid, ctx.self_iid)
           || P.findEquippedGear(b, ctx.self_pid, ctx.self_iid);
    if (!u) return { ok: true, value: null };
    const v = { ...u, _pid: ctx.self_pid };
    ctx.bindings[bind] = v;
    return { ok: true, value: v };
  }

  if (target.from_binding) {
    const v = ctx.bindings[target.from_binding];
    if (!v) return { ok: true, value: null };
    ctx.bindings[bind] = v;
    return { ok: true, value: v };
  }

  if (target.from_host) {
    const host = P.findHostOfGear(b, ctx.self_pid, ctx.self_iid);
    if (!host) return { ok: true, value: null };
    const v = { ...host, _pid: ctx.self_pid };
    ctx.bindings[bind] = v;
    return { ok: true, value: v };
  }

  if (target.from_trigger_source) {
    const u = P.findOnBoard(b, ctx.source_pid, ctx.source_iid);
    if (!u) return { ok: true, value: null };
    const v = { ...u, _pid: ctx.source_pid };
    ctx.bindings[bind] = v;
    return { ok: true, value: v };
  }

  if (target.from_event) {
    const arr = ctx.event_data?.[target.from_event];
    if (!Array.isArray(arr) || arr.length === 0) return { ok: true, value: null };
    const bindings = arr.map(e => ({ ...e, _pid: e._pid ?? e.pid }));
    ctx.bindings[bind] = bindings;
    return { ok: true, value: bindings };
  }

  if (ctx.bindings[bind] !== undefined) {
    return { ok: true, value: ctx.bindings[bind] };
  }

  const r = selectTarget(target, b, ctx, bind);
  if (r.kind === 'halt')  return { ok: false, halt: r.choice_needed };
  if (r.kind === 'skip')  return { ok: true, value: null, skipped: true };
  if (r.kind === 'empty') return { ok: true, value: null, empty: true };
  ctx.bindings[bind] = r.value;
  return { ok: true, value: r.value };
}

module.exports = { resolveTarget, describeFilter: _describeFilter };

});
define("lib/setup.js", function(module, exports, require){
'use strict';

const { DB } = require('./cards');
const { shuffle } = require('./rng');
const { traceInit } = require('./trace');
const { OPENING_HAND_SIZE, DECK_MIN_CARDS, DECK_MAX_CARDS, LEGEND_COUNT } = require('./constants');

function emptyZones(id) {
  return {
    hand: [], deck: [], trash: [], removed: [],
    legends: [], eddies: [], field: [],
    fixer: [4,6,8,10,12,20].map(s => ({ iid: `${id}_d${s}`, sides: s, value: 0 })),
    gigs: [],
  };
}

function createBoard() {
  const mp = id => ({
    id, zones: emptyZones(id),
    called_legend_this_turn: false,
    sold_card_this_turn: false,
    called_legend_defensive_this_turn: false,
    tapped: [],
    took_gig_this_turn: false,
  });
  const b = {
    p1: mp('p1'), p2: mp('p2'),
    turn_number: 0, active_player: 'p1', first_player: 'p1',
    phase: 'between_turns',
    current_attack: null, effect_stack: [], scheduled_effects: [],
    rate_limits: { p1: {}, p2: {} },
    overtime: false, winner: null, _next_iid: 1,
    _rng_seq: 0, _rngMap: null,
  };
  traceInit(b);
  return b;
}

function legendBaseName(c) {
  const sub = c.subname;
  return sub && c.name.endsWith(`: ${sub}`) ? c.name.slice(0, -(sub.length + 2)) : c.name;
}

function expandDeck(deckDef) {
  const ids = [];
  for (const { card_id, count } of deckDef.cards)
    for (let i = 0; i < count; i++) ids.push(card_id);
  return ids;
}

function validateDeck(deckDef) {
  const { legends = [], cards = [] } = deckDef;
  const errors = [], warnings = [];

  if (legends.length !== LEGEND_COUNT)
    errors.push(`Need exactly ${LEGEND_COUNT} legends, found ${legends.length}`);

  const legendNames = new Set();
  let dupLegendNames = false;
  for (const id of legends) {
    const c = DB[id];
    if (!c) { errors.push(`Unknown legend card "${id}"`); continue; }
    if (c.type !== 'Legend') { errors.push(`"${c.name}" is not a Legend`); continue; }
    const base = legendBaseName(c);
    if (legendNames.has(base)) {
      errors.push(`Two Legends named "${base}" — Legends must have different names`);
      dupLegendNames = true;
    }
    legendNames.add(base);
  }

  let total = 0;
  let overCopies = false;
  let badCount = false;
  for (const { card_id, count } of cards) {
    const c = DB[card_id];
    if (!c) { errors.push(`Unknown card "${card_id}"`); continue; }
    if (!Number.isInteger(count) || count < 1) {
      errors.push(`"${c.name}": count must be a whole number of 1 or more`);
      badCount = true;
      continue;
    }
    if (c.type === 'Legend') errors.push(`"${c.name}" must be in legends list, not deck`);
    if (count > 3) { errors.push(`"${c.name}": ${count} copies (max 3)`); overCopies = true; }
    total += count;
  }

  if (total < DECK_MIN_CARDS) errors.push(`${total} deck cards (min ${DECK_MIN_CARDS})`);
  if (total > DECK_MAX_CARDS) errors.push(`${total} deck cards (max ${DECK_MAX_CARDS})`);

  const ramPool = {};
  for (const id of legends) {
    const c = DB[id];
    if (!c) continue;
    const color = c.color?.toLowerCase();
    if (color) ramPool[color] = (ramPool[color] || 0) + (c.ram || 0);
  }
  let ramInvalid = false;
  for (const { card_id } of cards) {
    const c = DB[card_id];
    if (!c) continue;
    const color = c.color?.toLowerCase();
    const ram   = c.ram || 0;
    if (!color) { warnings.push(`"${c.name}" has no color — skipping RAM check`); continue; }
    if (!(color in ramPool)) { ramInvalid = true; continue; }
    const pool = ramPool[color] || 0;
    if (ram > pool) { warnings.push(`"${c.name}" needs ${ram} ${color} RAM but legends only provide ${pool}`); ramInvalid = true; }
  }

  return { errors, warnings, total, ramInvalid, legendCount: legends.length, overCopies, dupLegendNames, badCount };
}

function deckIsIllegal(deckDef) {
  const { total, ramInvalid, legendCount, overCopies, dupLegendNames, badCount } = validateDeck(deckDef);
  return total < DECK_MIN_CARDS || total > DECK_MAX_CARDS ||
         ramInvalid || legendCount !== 3 || overCopies || dupLegendNames || badCount;
} 
function setupGame(p1DeckDef, p2DeckDef, firstPlayer = 'p1', opts = {}) {
  const b = createBoard();
  b.first_player = firstPlayer;
  if (opts.seed !== undefined) b._rngState = opts.seed | 0;

  const preShuffled = opts.preShuffled || null;

  const makeZones = (id, deckDef, pre) => {
    const z = emptyZones(id);
    if (pre) {
      const handCards = pre.hand    || [];
      const deckCards = pre.deck    || [];
      const legCards  = pre.legends || deckDef.legends;
      z.deck    = [...handCards, ...deckCards].map(cid => ({ iid: String(b._next_iid++), card_id: cid }));
      z.legends = legCards.map(cid => ({
        iid: String(b._next_iid++), card_id: cid, state: 'ready', face: 'face_down', equipped_gear: [],
      }));

      b._rng_seq += 2;
    } else {
      z.deck    = shuffle(b, expandDeck(deckDef)).map(cid => ({ iid: String(b._next_iid++), card_id: cid }));
      z.legends = shuffle(b, deckDef.legends).map(cid => ({
        iid: String(b._next_iid++), card_id: cid, state: 'ready', face: 'face_down', equipped_gear: [],
      }));
    }
    return z;
  };

  b.p1.zones = makeZones('p1', p1DeckDef, preShuffled?.p1);
  b.p2.zones = makeZones('p2', p2DeckDef, preShuffled?.p2);

  if (b[firstPlayer].zones.legends[0]) b[firstPlayer].zones.legends[0].state = 'spent';
  if (b[firstPlayer].zones.legends[1]) b[firstPlayer].zones.legends[1].state = 'spent';

  // A deck shorter than the opening hand deals what it has.
  for (let i = 0; i < OPENING_HAND_SIZE; i++) {
    if (b.p1.zones.deck.length) b.p1.zones.hand.push(b.p1.zones.deck.shift());
    if (b.p2.zones.deck.length) b.p2.zones.hand.push(b.p2.zones.deck.shift());
  }

  b.active_player = firstPlayer;
  b.phase = 'between_turns';
  return b;
}

module.exports = { validateDeck, deckIsIllegal, setupGame };

});
define("lib/trace.js", function(module, exports, require){
'use strict';

const MAX_FRAMES = 500;

const SUMMARY_KEYS = ['n', 'amount', 'keyword', 'side', 'to', 'take_up_to', 'cost_eq'];

function traceInit(b) {
  b._trace = [];
}

function disableTrace(b) {
  b._trace = null;
}

function cleanBoardForExternal(b) {
  if (!b) return b;
  const { _trace, _rngMap, _rng_seq, _rngState, _card_count, ...rest } = b;
  return rest;
}

function trace(b, line) {
  if (!b || !b._trace) return;
  b._trace.push(line);
  if (b._trace.length > MAX_FRAMES) b._trace.splice(0, b._trace.length - MAX_FRAMES);
}

function fmtArgs(effect) {
  const parts = [];
  for (const k of SUMMARY_KEYS) {
    const v = effect[k];
    if (v === undefined) continue;
    parts.push(`${k}:${typeof v === 'object' ? '…' : v}`);
  }
  if (effect.target) {
    const t = effect.target;
    const brief = t.from_self ? 'self'
                : t.from_host ? 'host'
                : t.from_trigger_source ? 'trig_src'
                : t.from_binding ? `$${t.from_binding}`
                : (t.side || 'self') + '.' + (t.type || t.zone || '?');
    parts.push(`tgt:${brief}`);
  }
  return parts.length ? `{${parts.join(',')}}` : '';
}

function fmtCtx(b, ctx) {
  const t   = b.turn_number ?? 0;
  const ph  = ctx.event ? 'trig' : (b.phase || '?').slice(0, 4);
  const pid = ctx.self_pid || '??';
  const cid = ctx.self_card_id || '?';
  const iid = ctx.self_iid != null ? `#${ctx.self_iid}` : '';
  return `T${t}/${ph} ${pid}/${cid}${iid}`;
}

function traceEffect(b, ctx, effect, result) {
  const head    = fmtCtx(b, ctx);
  const args    = fmtArgs(effect);
  const outcome = result.continue ? 'ok' : `HALT:${result.choice_needed?.kind || '?'}`;
  trace(b, `${head} ${effect.action}${args} ${outcome}`);
}

function traceEventFired(b, event, baseCtx) {
  const t   = b.turn_number ?? 0;
  const pid = baseCtx.source_pid || '-';
  const cid = baseCtx.source_card_id || '-';
  const iid = baseCtx.source_iid != null ? `#${baseCtx.source_iid}` : '';
  trace(b, `T${t}/evt ${pid}/${cid}${iid} ${event}`);
}

function traceListener(b, event, pid, ref, outcome) {
  const t = b.turn_number ?? 0;
  trace(b, `T${t}/lis ${pid}/${ref.card_id}#${ref.iid} ${event} ${outcome}`);
}

module.exports = { traceInit, disableTrace, cleanBoardForExternal, trace, traceEffect, traceEventFired, traceListener };

});
define("lib/turn.js", function(module, exports, require){
'use strict';

const { fireEventResume, fireOrHalt, fireEventChain, effectiveKeywords, goSoloCost, legendCallCost } = require('./events');
const { resolveEffects, resumeEffects } = require('./effects');
const { trace } = require('./trace');
const { randFloat } = require('./rng');
const { effectivePlayCost, consumeNextPlayDiscount } = require('./cost');
const P = require('./primitives');

const {
  act, def, waiting, ended, haltToWaiting,
  availDice, getCard,
} = require('./board');
const { checkWin, canUnitAttack, hasAttackTarget } = require('./rules');
const { FIRST_READY_TURN } = require('./constants');

const {
  mainWaiting, afterChain, declareAttack, handleDefensive, handleAttackerInterrupt,
  handleStealChoice, resolveSpendActivated, playProgram,
} = require('./combat');

const rollDie = (b, die) => 1 + (0 | randFloat(b, `d.${die.iid}.t${b.turn_number}`) * die.sides);

// ─── MAIN-PHASE HELPERS ──────────────────────────────────────────────────────

function _resolveAnytimeSpend(b, input) {
  return resolveSpendActivated(b, input, b.active_player, { window: 'Anytime' });
}

function _fireEventsWithSpends(b, pid, spentLegends, events, ctx) {
  if (!spentLegends || !spentLegends.length) {
    return fireEventChain(b, events, ctx, pid);
  }
  const chain = [
    ...spentLegends.map(r => ({
      action: '_FireSubEvent', event: 'OnSpent',
      sub_ctx: { source_pid: pid, source_iid: r.iid, source_card_id: r.card_id },
    })),
    ...events.map(event => ({ action: '_FireSubEvent', event, sub_ctx: ctx })),
  ];
  const res = resolveEffects(chain, b, { bindings: {} });
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, pid);
  return null;
}

function _resolveChoiceResponse(b, input, defaultOwner) {
  if (!input.response || typeof input.response !== 'object')
    throw new Error('effect_choice_response needs a response object');
  const frame = b.effect_stack.pop();
  if (!frame) throw new Error('No halted effect to resume');

  trace(b, `T${b.turn_number}/choice ${defaultOwner} ${JSON.stringify(input.response)}`);

  const result = frame.kind === 'resume_fire_event'
    ? fireEventResume(frame.halted_state, input.response, b)
    : resumeEffects(frame.halted_state, input.response, b);

  if (!result?.halted) return null;
  return haltToWaiting(b, frame.kind, result, defaultOwner);
}

// ─── START PHASE ─────────────────────────────────────────────────────────────
function beginTurn(b) {
  b.turn_number += 1;
  b.phase = 'start';
  def(b).called_legend_defensive_this_turn = false;
  act(b).took_gig_this_turn = false;

  P.clearExpiredUntilKeywords(b, b.active_player);

  b.rate_limits[b.active_player] = {};

  const winner = checkWin(b);
  if (winner) { b.winner = winner; return ended(b); }

  if (b.turn_number >= FIRST_READY_TURN) P.readyAll(b, b.active_player);
  P.draw(b, b.active_player);
  if (b.winner) return ended(b);

  const avail = availDice(act(b));
  if (!avail.length) {
    act(b).called_legend_this_turn = false;
    act(b).sold_card_this_turn = false;
    b.phase = 'main';
    const w = fireOrHalt(b, 'OnPlayPhaseStart', { source_pid: b.active_player }, b.active_player);
    if (w) return w;
    return mainWaiting(b);
  }
  return waiting(b, { step: 'choose_gig_die', owner: b.active_player, available: avail });
}

function stepStart(b, input) {
  if (!input)
    return waiting(b, { step: 'choose_gig_die', owner: b.active_player, available: availDice(act(b)) });
  if (input.step !== 'choose_gig_die') throw new Error(`Unexpected start input: ${input.step}`);

  const p   = act(b);

  if (!availDice(p).includes(input.sides)) throw new Error(`d${input.sides} not available in fixer`);
  const idx = p.zones.fixer.findIndex(d => d.sides === input.sides);

  const [die] = p.zones.fixer.splice(idx, 1);
  die.value = rollDie(b, die);
  die.origin_pid = b.active_player;
  p.zones.gigs.push(die);
  p.took_gig_this_turn = true;

  p.called_legend_this_turn = false;
  p.sold_card_this_turn     = false;
  b.phase = 'main';

  const chain = [
    { action: '_FireSubEvent', event: 'OnGigRolled',
      sub_ctx: { source_pid: b.active_player,
                 event_data: { gig_iid: die.iid, gig_pid: b.active_player, sides: die.sides, value: die.value } } },
    { action: '_FireSubEvent', event: 'OnPlayPhaseStart',
      sub_ctx: { source_pid: b.active_player } },
  ];
  const res = resolveEffects(chain, b, { bindings: {} });
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, b.active_player);
  return mainWaiting(b);
}

// ─── MAIN PHASE ──────────────────────────────────────────────────────────────

function stepMain(b, input) {
  const pid = b.active_player;
  const p   = act(b);

  if (input?.step === 'effect_choice_response') {
    const halted = _resolveChoiceResponse(b, input, pid);
    if (halted) return halted;
    if (b.winner) return ended(b);
    if (b.phase === 'between_turns') return step(b, undefined);   // turn ended mid-chain
    return afterChain(b);
  }

  // A pending choice frame means the only legal input is an effect_choice_response
  // (handled above). Anything else — a combat sub-step included — would bypass
  // the choice and orphan its frame, so it is rejected first.
  if (b.effect_stack.length > 0)
    throw new Error('Resolve the pending choice before taking another action');

  if (b.current_attack) {
    if (b.current_attack.step === 'attacker_interrupt') return handleAttackerInterrupt(b, input);
    if (b.current_attack.step === 'defensive')          return handleDefensive(b, input);
    if (b.current_attack.step === 'choosing_gig')       return handleStealChoice(b, input);
  }

  if (!input || input.step === 'end_turn') return endTurn(b);

  switch (input.step) {

    case 'declare_attack':
      return declareAttack(b, input.attacker_iid, input.target);

    case 'tap_resource': {
      const { iid } = input;
      const isEddie  = p.zones.eddies.some(e => e.iid === iid && e.state === 'ready');
      const isLegend = p.zones.legends.some(l => l.iid === iid && l.state === 'ready' && P.legendSpendable(l));
      if (!isEddie && !isLegend) throw new Error('That card cannot be tapped');
      const idx = p.tapped.indexOf(iid);
      if (idx === -1) p.tapped.push(iid);
      else            p.tapped.splice(idx, 1);
      return mainWaiting(b);
    }

    case 'untap_resource': {
      p.tapped = p.tapped.filter(id => id !== input.iid);
      return mainWaiting(b);
    }

    case 'sell_card': {
      if (p.sold_card_this_turn) throw new Error('Already sold a card this turn');
      const idx = p.zones.hand.findIndex(c => c.iid === input.iid);
      if (idx === -1) throw new Error('Card not in hand');
      const c = getCard(p.zones.hand[idx].card_id);
      if (!c.eddie) throw new Error(`${c.name} has no sell tag`);
      const [ref] = p.zones.hand.splice(idx, 1);
      p.zones.eddies.push({ iid: ref.iid, card_id: ref.card_id, state: 'ready' });
      p.sold_card_this_turn = true;
      return mainWaiting(b);
    }

    case 'call_legend': {
      if (p.called_legend_this_turn) throw new Error('Already called a legend this turn');
      const callCost = legendCallCost(b, pid);
      const spentLegends = callCost > 0 ? P.spendTapped(p, callCost) : [];
      const leg = p.zones.legends.find(l => l.iid === input.iid);
      if (!leg || leg.face === 'face_up') throw new Error('Invalid legend target');
      leg.face = 'face_up';
      p.called_legend_this_turn = true;
      const _legCtx = { source_pid: pid, source_iid: leg.iid, source_card_id: leg.card_id };
      const w = _fireEventsWithSpends(b, pid, spentLegends, ['OnCall', 'OnFlip'], _legCtx);
      if (w) return w;
      return mainWaiting(b);
    }

    case 'play_card': {
      const idx = p.zones.hand.findIndex(c => c.iid === input.iid);
      if (idx === -1) throw new Error('Card not in hand');
      const ref = p.zones.hand[idx];
      const c   = getCard(ref.card_id);
      const effCost = effectivePlayCost(b, pid, ref, c);
      const spentLegends = effCost > 0 ? P.spendTapped(p, effCost) : [];
      consumeNextPlayDiscount(b, pid, c);   // play committed — the one-shot discount is used
      p.zones.hand.splice(idx, 1);

      if (c.type === 'Unit') {
        const unit = { iid: ref.iid, card_id: ref.card_id, state: 'ready', equipped_gear: [], entered_play_turn: b.turn_number };
        p.zones.field.push(unit);
        const _uCtx = { source_pid: pid, source_iid: unit.iid, source_card_id: unit.card_id };
        const w = _fireEventsWithSpends(b, pid, spentLegends, ['OnPlay', 'OnCardPlayed'], _uCtx);
        if (w) return w;

      } else if (c.type === 'Program') {
        const w = playProgram(b, pid, ref, spentLegends);
        if (w) return w;

      } else if (c.type === 'Gear') {
        if (!input.equip_to) throw new Error('Gear requires equip_to');

        const host = p.zones.field.find(u => u.iid === input.equip_to) ||
                     p.zones.legends.find(l => l.iid === input.equip_to && l.face === 'face_up');
        if (!host) throw new Error('Host unit/legend not found or not face-up');
        host.equipped_gear = host.equipped_gear || [];
        host.equipped_gear.push({ iid: ref.iid, card_id: ref.card_id });
        const _gCtx = { source_pid: pid, source_iid: ref.iid, source_card_id: ref.card_id };
        const w = _fireEventsWithSpends(b, pid, spentLegends, ['OnPlay', 'OnCardPlayed'], _gCtx);
        if (w) return w;
      }

      return mainWaiting(b);
    }


    case 'play_legend':
    case 'play_legend_solo': {
      const solo = input.step === 'play_legend_solo';
      const leg = p.zones.legends.find(l => l.iid === input.iid);
      if (!leg)                      throw new Error('Legend not found');
      if (leg.face !== 'face_up')    throw new Error('Legend must be face-up to play');
      const kw = effectiveKeywords(b, pid, leg);
      if (!kw.includes('GO_SOLO'))   throw new Error('Legend does not have GO SOLO');

      const c = getCard(leg.card_id);
      const cost = solo ? goSoloCost(b, pid, leg) : (c.cost || 0);   // solo: printed + SoloCostTax − discount
      const spentLegends = cost > 0 ? P.spendTapped(p, cost) : [];

      const lidx = p.zones.legends.indexOf(leg);
      p.zones.legends.splice(lidx, 1);
      const unit = {
        iid:               leg.iid,
        card_id:           leg.card_id,
        state:             solo ? 'ready' : leg.state,   // read after payment: a self-paid plain play arrives spent
        equipped_gear:     leg.equipped_gear || [],
        entered_play_turn: b.turn_number,
        from_solo:         true
      };
      if (!solo) unit._temp_keywords = ['NO_HASTE'];   // overrides the GO_SOLO haste; cleared at end of turn
      p.zones.field.push(unit);

      const _sCtx = { source_pid: pid, source_iid: unit.iid, source_card_id: unit.card_id };
      const w = _fireEventsWithSpends(b, pid, spentLegends, ['OnPlay', 'OnCardPlayed'], _sCtx);
      if (w) return w;
      return mainWaiting(b);
    }

    case 'activate_anytime_spend':
      return _resolveAnytimeSpend(b, input);

    default:
      throw new Error(`Unexpected main input: ${input.step}`);
  }
}

// ─── END OF TURN ─────────────────────────────────────────────────────────────

function endTurn(b) {

  const compelled = b[b.active_player].zones.field.find(
    u => u._must_attack_on === b.turn_number && canUnitAttack(u, b, b.active_player)
      && hasAttackTarget(b, u, b.active_player));
  if (compelled) throw new Error('A compelled unit must attack before you can end your turn');

  const res = resolveEffects([
    { action: '_FireSubEvent', event: 'OnEndTurn', sub_ctx: { source_pid: b.active_player } },
    { action: '_EndTurnCleanup' },
    { action: '_EndTurnFinish' },
  ], b, { bindings: {} });
  if (res.halted) return haltToWaiting(b, 'resume_effects', res, b.active_player);
  return step(b, undefined);
}

// ─── DISPATCHER ──────────────────────────────────────────────────────────────

function _checkCardConservation(b) {
  if (!b._trace || b.effect_stack.length !== 0) return;
  const n = P.countBoardRefs(b);
  if (b._card_count === undefined) { b._card_count = n; return; }
  if (n !== b._card_count) {
    trace(b, `T${b.turn_number}/warn card-count drift ${b._card_count}->${n}`);
    b._card_count = n;
  }
}

function step(board, input) {
  const b = structuredClone(board);
  _checkCardConservation(b);
  if (b.phase === 'between_turns') return beginTurn(b);
  switch (b.phase) {
    case 'start': return stepStart(b, input);
    case 'main':  return stepMain(b, input);
  }
  return ended(b);
}

function defaultPassAction(waitingFor) {
  switch (waitingFor?.step) {
    case 'main_phase':              return { step: 'end_turn' };
    case 'defensive_step':          return { step: 'pass_defensive' };
    case 'attacker_interrupt_step': return { step: 'pass_attacker_interrupt' };
    default:                        return null;
  }
}

module.exports = { step, defaultPassAction };

});
define("data/card_scripts.json", function(module, exports, require){
module.exports=[
  {
    "card_id": "WNTC-001",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ],
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "prompt": "Defeat a rival Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-077"
  },
  {
    "card_id": "WNTC-025"
  },
  {
    "card_id": "WNTC-005a",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ],
    "onCall": [
      {
        "action": "Mill",
        "n": 3
      },
      {
        "action": "RecoverFromTrash",
        "target": {
          "bind": "prog",
          "type": "CardRef",
          "zone": "trash",
          "filter": {
            "type": "Program",
            "subtype_has": "Braindance"
          },
          "chooser": "controller"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-004",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      },
      {
        "kind": "SelfPower",
        "expr": {
          "op": "mul",
          "args": [
            2,
            {
              "op": "gear_count"
            }
          ]
        },
        "when": {
          "active_player": "self"
        }
      }
    ]
  },
  {
    "card_id": "EP-001",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "controller",
          "card": {
            "faction": "Arasaka"
          },
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "controller"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          },
          {
            "action": "If",
            "cond": {
              "cond": "StreetCred",
              "op": "<",
              "value": 20
            },
            "then": [
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "card",
                  "type": "CardRef",
                  "zone": "hand",
                  "chooser": "controller"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-012",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Spend Kerry: if you control a Gig with 8+ value, draw 2.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "condition": {
          "cond": "HasInZone",
          "zone": "gigs",
          "filter": {
            "value_gte": 8
          }
        },
        "effect": [
          {
            "action": "Draw",
            "n": 2
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-014",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      },
      {
        "kind": "SelfPower",
        "expr": 2,
        "when": {
          "during_fight": true,
          "vs_type": "Legend"
        }
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnGigValueChanged",
          "by": "opponent"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "event_field",
            "field": "gig_pid"
          },
          "op": "==",
          "rhs": {
            "op": "self_pid"
          }
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Meredith: add a card from your trash to your hand?",
            "body": [
              {
                "action": "RecoverFromTrash",
                "target": {
                  "bind": "card",
                  "type": "CardRef",
                  "zone": "trash",
                  "chooser": "controller",
                  "optional": true
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-009",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self",
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "iid"
        },
        "prompt": "Pay 2 €$: gain power equal to a friendly max Gig this turn.",
        "cost": {
          "eddies": 2
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "friendly",
              "filter": {
                "value_eq_sides": true
              },
              "chooser": "controller",
              "optional": true,
              "prompt": "Choose a max Gig"
            }
          },
          {
            "action": "GrantTempPower",
            "target": {
              "from_self": true
            },
            "amount": {
              "op": "gig_value",
              "ref": "g"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-016",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": ">",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        },
        "then": [
          {
            "action": "Defeat",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "filter": {
                "power_lte": 3
              },
              "prompt": "Defeat a rival unit (power ≤ 3)"
            }
          }
        ],
        "else": [
          {
            "action": "Defeat",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "filter": {
                "power_lte": 2
              },
              "prompt": "Defeat a rival unit (power ≤ 2)"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-030",
    "playCostModifier": {
      "discount": {
        "op": "count",
        "side": "self",
        "zone": "gigs",
        "filter": {
          "value_gte": 8
        }
      },
      "min": 1
    },
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "filter": {
            "power_lt_friendly_max": true
          },
          "prompt": "Defeat a rival unit weaker than one of your units"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-036",
    "onCall": [
      {
        "action": "Optional",
        "body": [
          {
            "action": "DefeatGear",
            "target": {
              "bind": "gear",
              "type": "Gear",
              "side": "friendly",
              "chooser": "controller"
            }
          }
        ]
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "gear"
        },
        "then": [
          {
            "action": "Draw",
            "n": 2
          }
        ],
        "else": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "spend_activated",
        "quick": true,
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Dum Dum: give a friendly Unit +1 power per equipped Gear this turn.",
        "cost": {
          "eddies": 1,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "GrantTempPower",
            "target": {
              "bind": "u",
              "type": "Unit",
              "side": "friendly",
              "chooser": "controller"
            },
            "amount": {
              "op": "gear_count",
              "ref": "u"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-039",
    "abilities": [
      {
        "kind": "spend_activated",
        "quick": true,
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Play a Gear (cost ≤2) from your hand for free, equipped.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "PlayGearFromZone",
            "target": {
              "type": "Gear",
              "side": "friendly",
              "zone": "hand",
              "filter": {
                "cost_lte": 2
              },
              "chooser": "controller"
            },
            "dest": {
              "zone": "in_play",
              "side": "friendly",
              "chooser": "controller",
              "prompt": "Equip to a friendly Unit or face-up Legend"
            }
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnDefeated",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "event_field",
            "field": "gear_count"
          },
          "op": ">",
          "rhs": 0
        },
        "effect": [
          {
            "action": "ScryTrash",
            "n": 2,
            "trash_up_to": 1,
            "min_take": 1,
            "prompt": "River Ward: trash 1 of the top 2 cards"
          }
        ]
      }
    ]
  },
  {
    "card_id": "HEIST-001",
    "onCall": [
      {
        "action": "SearchTopN",
        "n": 5,
        "take_up_to": 2,
        "filter": {
          "type": "Gear",
          "cost_lte": 2
        }
      }
    ]
  },
  {
    "card_id": "WNTC-045",
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Gilded Matón: defeat a friendly Gear to defeat a rival Unit (cost ≤3)?",
        "body": [
          {
            "action": "DefeatGear",
            "target": {
              "bind": "g",
              "type": "Gear",
              "side": "friendly",
              "chooser": "controller"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "BindingSet",
              "name": "g"
            },
            "then": [
              {
                "action": "Defeat",
                "target": {
                  "bind": "u",
                  "type": "Unit",
                  "side": "opponent",
                  "filter": {
                    "cost_lte": 3
                  },
                  "chooser": "controller"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-046",
    "onPlay": [
      {
        "action": "RevealTop",
        "n": 4,
        "bind": "revealed"
      },
      {
        "action": "TakeFromBound",
        "from": "revealed",
        "filter": {
          "cost_in": {
            "op": "gig_values",
            "side": "self"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-044",
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "filter": {
            "cost_lte": 2
          },
          "prompt": "Defeat a rival Unit (cost ≤ 2)"
        }
      }
    ],
    "onDefeated": [
      {
        "action": "RivalDiscards",
        "n": 1,
        "bind": "first"
      },
      {
        "action": "If",
        "cond": {
          "cond": "GigValueExists",
          "side": "friendly",
          "value": {
            "op": "ref",
            "name": "first.cost"
          }
        },
        "then": [
          {
            "action": "RivalDiscards",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-041",
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "bind": "units",
          "type": "Unit",
          "side": "both",
          "quantifier": "all",
          "filter": {
            "exclude_self": true
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-064",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "host"
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "gig",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Zetatech Faceplate: choose a Gig"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "delta",
            "min": -1,
            "max": 1,
            "chooser": "controller",
            "prompt": "Zetatech Faceplate: adjust the Gig by up to 1, up or down"
          },
          {
            "action": "AdjustGig",
            "target": {
              "from_binding": "gig"
            },
            "amount": {
              "op": "ref",
              "name": "delta"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "DistinctGigValueCount",
              "side": "self",
              "op": ">=",
              "value": 3
            },
            "then": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-060",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "host",
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "iid"
        },
        "effect": [
          {
            "action": "TransferGig",
            "target": {
              "bind": "gig",
              "type": "Gig",
              "side": "opponent",
              "filter": {
                "value_not_in": {
                  "op": "gig_values",
                  "side": "self"
                }
              },
              "chooser": "controller"
            },
            "to": "controller"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-067",
    "quick": true,
    "onPlay": [
      {
        "action": "GrantTempPower",
        "target": {
          "bind": "unit",
          "type": "Unit",
          "side": "both",
          "chooser": "controller",
          "filter": {
            "has_equipped_gear": true
          }
        },
        "amount": {
          "op": "mul",
          "args": [
            3,
            {
              "op": "gear_count",
              "ref": "unit"
            }
          ]
        }
      },
      {
        "action": "ScheduleDefeat",
        "target": {
          "from_binding": "unit"
        },
        "condition": {
          "cond": "SelfDidCombat"
        }
      }
    ]
  },
  {
    "card_id": "EP-012",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      },
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ]
  },
  {
    "card_id": "WNTC-071",
    "abilities": [
      {
        "kind": "spend_activated",
        "quick": true,
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Goro: give a friendly Unit (cost ≤4) Blocker this turn (+1 power with a value-pair).",
        "cost": {
          "eddies": 1,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "GrantTempKeyword",
            "target": {
              "bind": "u",
              "type": "Unit",
              "side": "friendly",
              "filter": {
                "cost_lte": 4
              },
              "chooser": "controller"
            },
            "keyword": "BLOCKER"
          },
          {
            "action": "If",
            "cond": {
              "cond": "HasValuePair",
              "side": "friendly"
            },
            "then": [
              {
                "action": "GrantTempPower",
                "target": {
                  "from_binding": "u"
                },
                "amount": 1
              }
            ]
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnBlock",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Goro: discard 1 to draw 1?",
            "body": [
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "d",
                  "type": "CardRef",
                  "zone": "hand",
                  "chooser": "controller"
                }
              },
              {
                "action": "If",
                "cond": {
                  "cond": "BindingSet",
                  "name": "d"
                },
                "then": [
                  {
                    "action": "Draw",
                    "n": 1
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-075",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Panam: move a Gear from this Legend to an unequipped friendly Unit, then ready it.",
        "cost": {
          "eddies": 2,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "Equip",
            "source": {
              "bind": "gear",
              "type": "Gear",
              "equipped_to": {
                "from_self": true
              },
              "chooser": "controller"
            },
            "dest": {
              "bind": "host",
              "type": "Unit",
              "side": "friendly",
              "filter": {
                "gear_count": 0
              },
              "chooser": "controller"
            }
          },
          {
            "action": "Ready",
            "target": {
              "from_binding": "host"
            }
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "add",
            "args": [
              {
                "op": "count",
                "zone": "field",
                "filter": {
                  "has_equipped_gear": true
                }
              },
              {
                "op": "count",
                "zone": "legends",
                "filter": {
                  "has_equipped_gear": true
                }
              }
            ]
          },
          "op": ">=",
          "rhs": 5
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "filter": {
                "has_equipped_gear": true
              },
              "quantifier": "all"
            }
          },
          {
            "action": "Ready",
            "target": {
              "type": "Legend",
              "side": "friendly",
              "filter": {
                "has_equipped_gear": true
              },
              "quantifier": "all"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "EP-013",
    "statics": [
      {
        "kind": "Aura",
        "affects": {
          "side": "friendly",
          "filter": {
            "type": "Unit",
            "faction": "Arasaka"
          }
        },
        "expr": 1,
        "when": {
          "role": "attacker"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-087",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "ADRENALINE"
      }
    ]
  },
  {
    "card_id": "WNTC-092",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "self"
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "filter": {
                "exclude_self": true,
                "power_eq": {
                  "op": "event_field",
                  "field": "stolen_gigs[0].value"
                }
              },
              "chooser": "controller"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-088",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "HASTE_VS_SPENT"
      }
    ],
    "onPlay": [
      {
        "action": "Spend",
        "target": {
          "bind": "targets",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "quantifier": "upto_n",
          "n": {
            "op": "value_pair_count",
            "side": "self"
          },
          "prompt": "Spend rival units (one per friendly value-pair)"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-101",
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Set a Gig's value to another Gig's value?",
        "body": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "src",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Copy value FROM"
            }
          },
          {
            "action": "SetGigValue",
            "target": {
              "bind": "dst",
              "type": "Gig",
              "side": "both",
              "filter": {
                "exclude_binding": "src"
              },
              "chooser": "controller",
              "prompt": "Set value ON"
            },
            "amount": {
              "op": "gig_value",
              "ref": "src"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "HasValuePair",
              "side": "self"
            },
            "then": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-107",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "controller",
          "card": {
            "any_of": [
              {
                "faction": "Corpo"
              },
              {
                "faction": "Ganger"
              }
            ]
          }
        },
        "effect": [
          {
            "action": "ReadyEddie",
            "n": 1
          }
        ]
      },
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Evelyn: a rival Unit must attack next turn if it can.",
        "cost": {
          "eddies": 1,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "CompelAttack",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "HEIST-011",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardPlayed",
          "by": "controller",
          "card": {
            "color": "Blue",
            "any_of": [
              {
                "type": "Unit"
              },
              {
                "type": "Gear"
              }
            ]
          },
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "controller"
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Jackie: decrease a friendly Gig by up to 2?",
            "body": [
              {
                "action": "SelectTarget",
                "target": {
                  "bind": "g",
                  "type": "Gig",
                  "side": "friendly",
                  "chooser": "controller",
                  "prompt": "Jackie: choose a Gig to decrease"
                }
              },
              {
                "action": "ChooseAmount",
                "bind_to": "d",
                "min": 1,
                "max": 2,
                "prompt": "Decrease by 1 or 2"
              },
              {
                "action": "DecreaseGig",
                "target": {
                  "bind": "g"
                },
                "amount": {
                  "op": "ref",
                  "name": "d"
                }
              },
              {
                "action": "If",
                "cond": {
                  "cond": "And",
                  "args": [
                    {
                      "cond": "Compare",
                      "lhs": {
                        "op": "gig_value",
                        "ref": "g"
                      },
                      "op": "==",
                      "rhs": 1
                    },
                    {
                      "cond": "Compare",
                      "lhs": {
                        "op": "ref",
                        "name": "g.prev_value"
                      },
                      "op": "!=",
                      "rhs": 1
                    }
                  ]
                },
                "then": [
                  {
                    "action": "Draw",
                    "n": 1
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-120",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "ADRENALINE"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "effect": [
          {
            "action": "ReturnToHand",
            "target": {
              "from_self": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-123",
    "onPlay": [
      {
        "action": "Optional",
        "body": [
          {
            "action": "Discard",
            "n": 1,
            "target": {
              "bind": "prog",
              "type": "CardRef",
              "zone": "hand",
              "filter": {
                "type": "Program"
              },
              "chooser": "controller"
            }
          }
        ]
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "prog"
        },
        "then": [
          {
            "action": "BottomDeckFromField",
            "target": {
              "bind": "unit",
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller"
            }
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "Optional",
            "body": [
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "prog",
                  "type": "CardRef",
                  "zone": "hand",
                  "filter": {
                    "type": "Program"
                  },
                  "chooser": "controller"
                }
              }
            ]
          },
          {
            "action": "If",
            "cond": {
              "cond": "BindingSet",
              "name": "prog"
            },
            "then": [
              {
                "action": "BottomDeckFromField",
                "target": {
                  "bind": "unit",
                  "type": "Unit",
                  "side": "opponent",
                  "chooser": "controller"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-131",
    "onPlay": [
      {
        "action": "GrantTempKeyword",
        "target": {
          "bind": "rival",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller"
        },
        "keyword": "CANNOT_ATTACK",
        "until": "controller_next_turn"
      },
      {
        "action": "If",
        "cond": {
          "cond": "And",
          "args": [
            {
              "cond": "HasInZone",
              "side": "self",
              "zone": "gigs",
              "filter": {
                "value": 1
              }
            },
            {
              "cond": "CanCallLegend"
            }
          ]
        },
        "then": [
          {
            "action": "Optional",
            "prompt": "Chrome Reverie: Call a Legend for free?",
            "body": [
              {
                "action": "CallLegend"
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-027",
    "onPlay": [
      {
        "action": "Mill",
        "n": 3,
        "bind": "milled"
      },
      {
        "action": "RecoverFromTrash",
        "target": {
          "bind": "unit",
          "type": "CardRef",
          "zone": "trash",
          "filter": {
            "type": "Unit",
            "in_binding": "milled"
          },
          "chooser": "controller",
          "prompt": "Add a Unit from among the trashed cards to your hand"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-051",
    "onPlay": [
      {
        "action": "SpendSelf"
      },
      {
        "action": "Spend",
        "target": {
          "bind": "rival",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "prompt": "Spend a rival Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-066",
    "onPlay": [
      {
        "action": "SellTopCard"
      },
      {
        "action": "If",
        "cond": {
          "cond": "And",
          "args": [
            {
              "cond": "HasInZone",
              "side": "self",
              "zone": "gigs",
              "filter": {
                "value_parity": "even"
              }
            },
            {
              "cond": "HasInZone",
              "side": "self",
              "zone": "gigs",
              "filter": {
                "value_parity": "odd"
              }
            }
          ]
        },
        "then": [
          {
            "action": "Draw",
            "n": 2
          }
        ]
      }
    ]
  },
  {
    "card_id": "EP-003",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": ">",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        },
        "then": [
          {
            "action": "Defeat",
            "target": {
              "bind": "u",
              "type": "Unit",
              "side": "opponent",
              "filter": {
                "power_lte": 5
              },
              "chooser": "controller",
              "prompt": "Defeat a rival Unit (power 5 or less)"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-019",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "If",
            "cond": {
              "cond": "Compare",
              "lhs": {
                "op": "self_power"
              },
              "op": ">=",
              "rhs": 5
            },
            "then": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-026",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWinFight",
          "by": "host"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-053",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ]
  },
  {
    "card_id": "WNTC-055",
    "onDefeated": [
      {
        "action": "MarkPeeked",
        "target": {
          "type": "Legend",
          "side": "friendly",
          "face": "face_down",
          "quantifier": "all"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "CanCallLegend"
        },
        "then": [
          {
            "action": "Optional",
            "prompt": "T-Bug: Call a Legend for free?",
            "body": [
              {
                "action": "CallLegend"
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-048",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "GrantTempPower",
            "target": {
              "from_self": true
            },
            "amount": {
              "op": "mul",
              "args": [
                2,
                {
                  "op": "count",
                  "side": "self",
                  "zone": "gigs",
                  "filter": {
                    "value_parity": "even"
                  }
                }
              ]
            }
          }
        ]
      }
    ],
    "onDefeated": [
      {
        "action": "Draw",
        "n": {
          "op": "count",
          "side": "self",
          "zone": "gigs",
          "filter": {
            "value_parity": "odd"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-061",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "host"
        },
        "effect": [
          {
            "action": "MarkPeeked",
            "target": {
              "bind": "leg",
              "type": "Legend",
              "side": "friendly",
              "face": "face_down",
              "chooser": "controller",
              "optional": true,
              "prompt": "Look at a friendly face-down Legend"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-062",
    "statics": [
      {
        "kind": "AuraKeyword",
        "affects": {
          "is": "equipped_host"
        },
        "keyword": "BLOCKER"
      }
    ]
  },
  {
    "card_id": "WNTC-065",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "g",
          "type": "Gig",
          "side": "both",
          "chooser": "controller",
          "optional": true,
          "prompt": "Choose a Gig to adjust"
        }
      },
      {
        "action": "ChooseAmount",
        "bind_to": "d",
        "min": -1,
        "max": 1,
        "chooser": "controller",
        "prompt": "Afterparty at Lizzie's: adjust the Gig by up to 1, up or down"
      },
      {
        "action": "AdjustGig",
        "target": {
          "from_binding": "g"
        },
        "amount": {
          "op": "ref",
          "name": "d"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "DistinctGigValueCount",
          "side": "self",
          "op": ">=",
          "value": 2
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-076",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "CANNOT_ATTACK"
      },
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ]
  },
  {
    "card_id": "WNTC-095",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "from_host": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-097",
    "onPlay": [
      {
        "action": "Spend",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "opponent",
          "filter": {
            "cost_lte": 4
          },
          "chooser": "controller",
          "prompt": "Spend a rival Unit (cost 4 or less)"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-113",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          },
          {
            "action": "If",
            "cond": {
              "cond": "Compare",
              "lhs": {
                "op": "street_cred",
                "side": "self"
              },
              "op": ">",
              "rhs": {
                "op": "street_cred",
                "side": "opponent"
              }
            },
            "then": [
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "d",
                  "type": "CardRef",
                  "zone": "hand",
                  "chooser": "controller",
                  "prompt": "Discard a card"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "HEIST-015",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "UNBLOCKABLE",
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": "<",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-128",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "host"
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "optional": true,
              "prompt": "Choose a Gig to decrease"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "d",
            "min": 0,
            "max": 2,
            "chooser": "controller",
            "prompt": "Decrease by up to 2"
          },
          {
            "action": "DecreaseGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "d"
            }
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "HostNamed",
          "name": "V"
        },
        "effect": [
          {
            "action": "ReadyEddie",
            "n": 2
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-132",
    "quick": true,
    "onPlay": [
      {
        "action": "GrantTempPower",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "prompt": "Give a rival Unit -1 power"
        },
        "amount": -1
      },
      {
        "action": "Draw",
        "n": 1
      }
    ]
  },
  {
    "card_id": "WNTC-103",
    "quick": true,
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "optional": true,
          "prompt": "Choose a rival Unit (steals 1 fewer Gig this turn)"
        }
      },
      {
        "action": "ModifyStealCount",
        "target": {
          "from_binding": "u"
        },
        "amount": -1
      },
      {
        "action": "If",
        "cond": {
          "cond": "BoundMatches",
          "ref": "u",
          "filter": {
            "any_of": [
              {
                "subtype_has": "AI"
              },
              {
                "subtype_has": "Drone"
              },
              {
                "subtype_has": "Vehicle"
              }
            ]
          }
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-054",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "SearchTopN",
            "n": 3,
            "take_up_to": 1,
            "filter": {
              "type": "Gear"
            },
            "trash_remainder": false,
            "prompt": "Sketchy Ripper: reveal a Gear and add it to your hand"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-117",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ],
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Lizzy Wizzy: play a Program (cost ≤3) from hand or trash for free?",
        "body": [
          {
            "action": "PlayFromZone",
            "target": {
              "type": "Program",
              "side": "self",
              "zone": "hand_or_trash",
              "filter": {
                "cost_lte": 3
              },
              "chooser": "controller",
              "prompt": "Choose a Program (cost ≤3) from hand or trash"
            },
            "to": "deck"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-006",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "event_field",
            "field": "stolen_gigs[0].sides"
          },
          "op": "==",
          "rhs": 6
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "6th Street Recruits: increase a Gig by up to 6?",
            "body": [
              {
                "action": "SelectTarget",
                "target": {
                  "bind": "g",
                  "type": "Gig",
                  "side": "friendly",
                  "chooser": "controller",
                  "prompt": "6th Street Recruits: choose a Gig to increase"
                }
              },
              {
                "action": "ChooseAmount",
                "bind_to": "amt",
                "min": 1,
                "max": 6,
                "prompt": "Increase by how much?"
              },
              {
                "action": "IncreaseGig",
                "target": {
                  "from_binding": "g"
                },
                "amount": {
                  "op": "ref",
                  "name": "amt"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-093",
    "abilities": [
      {
        "kind": "spend_activated",
        "quick": true,
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Overwatch: pay 1€$, discard a card, defeat a spent rival Unit costing ≤ that card.",
        "cost": {
          "eddies": 1,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "dc",
              "type": "CardRef",
              "zone": "hand",
              "side": "self",
              "chooser": "controller",
              "prompt": "Overwatch: choose a card to discard"
            }
          },
          {
            "action": "Discard",
            "target": {
              "from_binding": "dc"
            }
          },
          {
            "action": "Defeat",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "prompt": "Overwatch: defeat a spent rival Unit",
              "filter": {
                "state": "spent",
                "cost_lte": {
                  "op": "card_cost",
                  "ref": "dc"
                }
              }
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-119",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "CANNOT_ATTACK"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "effect": [
          {
            "action": "ChooseCardType",
            "bind": "misty_type",
            "prompt": "Misty Olszewski: choose a card type"
          },
          {
            "action": "RevealTop",
            "n": 1,
            "bind": "misty_top"
          },
          {
            "action": "AckReveal",
            "from": "misty_top"
          },
          {
            "action": "If",
            "cond": {
              "cond": "BoundMatches",
              "ref": "misty_top",
              "filter": {
                "type_eq": {
                  "op": "binding",
                  "name": "misty_type"
                }
              }
            },
            "then": [
              {
                "action": "ReadyEddie",
                "n": 1
              }
            ]
          },
          {
            "action": "TakeFromBound",
            "from": "misty_top",
            "filter": {
              "type_eq": {
                "op": "binding",
                "name": "misty_type"
              }
            },
            "trash_remainder": true
          }
        ]
      }
    ]
  },
  {
    "card_id": "HEIST-012",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ]
  },
  {
    "card_id": "WNTC-122",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ],
    "onPlay": [
      {
        "action": "CompelAttack",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-037",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnGigRolled",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Kerry: ignore the result and reroll this Gig once?",
            "body": [
              {
                "action": "RerollGig"
              }
            ]
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnGigRolled",
          "by": "controller"
        },
        "condition": {
          "cond": "IsMinOrMax",
          "value": {
            "op": "event_field",
            "field": "value"
          },
          "sides": {
            "op": "event_field",
            "field": "sides"
          }
        },
        "effect": [
          {
            "action": "If",
            "cond": {
              "cond": "Compare",
              "lhs": {
                "op": "event_field",
                "field": "sides"
              },
              "op": "==",
              "rhs": 20
            },
            "then": [
              {
                "action": "Draw",
                "n": 3
              }
            ],
            "else": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-013",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnBlock",
          "by": "self"
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "friendly",
              "chooser": "controller",
              "optional": true,
              "prompt": "La Llorona: choose a Gig to increase"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "d",
            "min": 0,
            "max": 3,
            "chooser": "controller",
            "prompt": "Increase by up to 3"
          },
          {
            "action": "IncreaseGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "d"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-089",
    "statics": [
      {
        "kind": "Aura",
        "affects": {
          "side": "friendly",
          "exclude_self": true,
          "filter": {
            "type": "Unit"
          }
        },
        "expr": 2,
        "when": {
          "role": "attacker"
        }
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "quantifier": "upto_n",
              "n": 3,
              "chooser": "controller",
              "prompt": "Saul Bright: ready up to 3 friendly Units"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-022",
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Steel Dragon: play a Unit (cost ≤4) from hand or trash for free?",
        "body": [
          {
            "action": "PlayFromZone",
            "target": {
              "bind": "played",
              "type": "Unit",
              "side": "self",
              "zone": "hand_or_trash",
              "filter": {
                "cost_lte": 4
              },
              "chooser": "controller",
              "optional": true,
              "prompt": "Choose a Unit (cost ≤4) from hand or trash"
            },
            "to": "field"
          },
          {
            "action": "GrantTempKeyword",
            "target": {
              "from_binding": "played"
            },
            "keyword": "HASTE_VS_SPENT"
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnDefeated",
          "by": "controller",
          "card": {
            "type": "Unit",
            "faction": "Arasaka"
          },
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "controller"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-018",
    "onDefeated": [
      {
        "action": "RecoverFromTrash",
        "target": {
          "type": "Unit",
          "side": "self",
          "zone": "trash",
          "filter": {
            "exclude_self": true
          },
          "chooser": "controller",
          "prompt": "Screw: add another Unit from your trash to your hand"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-033",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "g",
          "type": "Gig",
          "side": "friendly",
          "chooser": "controller",
          "optional": true,
          "prompt": "Industrial Assembly: choose a Gig to increase"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "g"
        },
        "then": [
          {
            "action": "ChooseAmount",
            "bind_to": "amt",
            "min": 1,
            "max": 4,
            "chooser": "controller",
            "prompt": "Increase by how much?"
          },
          {
            "action": "IncreaseGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "amt"
            }
          }
        ]
      },
      {
        "action": "If",
        "cond": {
          "cond": "HasInZone",
          "side": "self",
          "zone": "gigs",
          "filter": {
            "value_gte": 8
          }
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-034",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "d20",
          "type": "Gig",
          "side": "friendly",
          "filter": {
            "sides": 20
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "Over the Edge: choose a friendly d20"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "d20"
        },
        "then": [
          {
            "action": "Defeat",
            "target": {
              "type": "Unit",
              "side": "both",
              "filter": {
                "power_lte": {
                  "op": "gig_value",
                  "ref": "d20"
                }
              },
              "chooser": "controller",
              "optional": true,
              "prompt": "Over the Edge: defeat a Unit with power ≤ the d20's value"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "HEIST-002",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "gig",
          "type": "Gig",
          "side": "both",
          "chooser": "controller",
          "optional": true,
          "prompt": "Dexter DeShawn: choose a Gig to adjust"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "gig"
        },
        "then": [
          {
            "action": "ChooseAmount",
            "bind_to": "delta",
            "min": -1,
            "max": 1,
            "chooser": "controller",
            "prompt": "Dexter DeShawn: adjust the Gig by up to 1, up or down"
          },
          {
            "action": "AdjustGig",
            "target": {
              "from_binding": "gig"
            },
            "amount": {
              "op": "ref",
              "name": "delta"
            }
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "gig",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "optional": true,
              "prompt": "Dexter DeShawn: choose a Gig to adjust"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "BindingSet",
              "name": "gig"
            },
            "then": [
              {
                "action": "ChooseAmount",
                "bind_to": "delta",
                "min": -1,
                "max": 1,
                "chooser": "controller",
                "prompt": "Dexter DeShawn: adjust the Gig by up to 1, up or down"
              },
              {
                "action": "AdjustGig",
                "target": {
                  "from_binding": "gig"
                },
                "amount": {
                  "op": "ref",
                  "name": "delta"
                }
              }
            ]
          }
        ]
      }
    ],
    "onDefeated": [
      {
        "action": "If",
        "cond": {
          "cond": "Or",
          "args": [
            {
              "cond": "Compare",
              "lhs": {
                "op": "sub",
                "args": [
                  {
                    "op": "street_cred",
                    "side": "self"
                  },
                  {
                    "op": "street_cred",
                    "side": "opponent"
                  }
                ]
              },
              "op": ">=",
              "rhs": 10
            },
            {
              "cond": "Compare",
              "lhs": {
                "op": "sub",
                "args": [
                  {
                    "op": "street_cred",
                    "side": "opponent"
                  },
                  {
                    "op": "street_cred",
                    "side": "self"
                  }
                ]
              },
              "op": ">=",
              "rhs": 10
            }
          ]
        },
        "then": [
          {
            "action": "Draw",
            "n": 2
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-058",
    "onPlay": [
      {
        "action": "PlayGearFromZone",
        "target": {
          "type": "Gear",
          "side": "self",
          "zone": "trash",
          "filter": {
            "faction": "Cyberware",
            "cost_lte": 2
          },
          "chooser": "controller",
          "prompt": "Viktor Vektor: play a CYBERWARE Gear (cost ≤2) from your trash"
        },
        "dest": {
          "type": "Unit",
          "side": "friendly",
          "filter": {
            "exclude_self": true
          },
          "chooser": "controller",
          "prompt": "Viktor Vektor: equip it to another friendly Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-078",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "mod",
            "args": [
              {
                "op": "street_cred",
                "side": "self"
              },
              2
            ]
          },
          "op": "==",
          "rhs": 0
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "EP-017",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "condition": {
          "cond": "And",
          "args": [
            {
              "cond": "Compare",
              "lhs": {
                "op": "legend_face_count",
                "side": "self",
                "face": "face_down"
              },
              "op": "==",
              "rhs": 0
            },
            {
              "cond": "Compare",
              "lhs": {
                "op": "legend_face_count",
                "side": "self",
                "face": "face_up"
              },
              "op": ">=",
              "rhs": 1
            }
          ]
        },
        "effect": [
          {
            "action": "GrantTempPower",
            "target": {
              "from_self": true
            },
            "amount": 5
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-083",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "HASTE_VS_GIGS",
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "gig_count",
            "side": "opponent"
          },
          "op": ">",
          "rhs": {
            "op": "gig_count",
            "side": "self"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-109",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "RevealTop",
            "n": 1,
            "bind": "top"
          },
          {
            "action": "GrantTempPower",
            "target": {
              "from_self": true
            },
            "amount": {
              "op": "card_cost",
              "ref": "top"
            }
          },
          {
            "action": "TakeFromBound",
            "from": "top"
          }
        ]
      }
    ],
    "onDefeated": [
      {
        "action": "RivalDiscards",
        "n": 1
      }
    ]
  },
  {
    "card_id": "WNTC-112",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "SelfStoleGig"
        },
        "effect": [
          {
            "action": "ReadyEddie",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-136",
    "quick": true,
    "onPlay": [
      {
        "action": "PreventFightDefeat"
      }
    ]
  },
  {
    "card_id": "WNTC-115",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "CANNOT_ATTACK",
        "condition": {
          "cond": "Not",
          "arg": {
            "cond": "PlayedProgramThisTurn"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-043",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnBlock",
          "by": "self"
        },
        "effect": [
          {
            "action": "RivalDiscards",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-099",
    "onPlay": [
      {
        "action": "RevealTop",
        "n": 2,
        "bind": "top_two"
      },
      {
        "action": "AckReveal",
        "from": "top_two"
      },
      {
        "action": "Optional",
        "chooser": "opponent",
        "reveal_from": "top_two",
        "accept_label": "TRASH",
        "decline_label": "KEEP",
        "prompt": "Your rival revealed 2 cards from their deck. TRASH them and they draw 2, or KEEP them and they go to their hand.",
        "body": [
          {
            "action": "TakeFromBound",
            "from": "top_two",
            "take_none": true,
            "trash_remainder": true
          },
          {
            "action": "Draw",
            "n": 2
          }
        ],
        "otherwise": [
          {
            "action": "TakeFromBound",
            "from": "top_two"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-028",
    "onPlay": [
      {
        "action": "AddBadge",
        "trigger": {
          "event": "OnWinFight",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "event_field",
            "field": "margin"
          },
          "op": ">=",
          "rhs": 3
        },
        "effect": [
          {
            "action": "TransferGig",
            "to": "controller",
            "target": {
              "type": "Gig",
              "side": "opponent",
              "chooser": "controller",
              "prompt": "Steal a gig"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-072",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Hanako: swap a friendly Gig with a rival Gig.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "mine",
              "type": "Gig",
              "side": "friendly",
              "chooser": "controller",
              "prompt": "Swap: choose your Gig"
            }
          },
          {
            "action": "SelectTarget",
            "target": {
              "bind": "theirs",
              "type": "Gig",
              "side": "opponent",
              "chooser": "controller",
              "prompt": "Swap: choose the rival Gig"
            }
          },
          {
            "action": "SwapGig",
            "a": {
              "from_binding": "mine"
            },
            "b": {
              "from_binding": "theirs"
            }
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnPlayPhaseStart",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Draw",
            "n": {
              "op": "value_pair_count",
              "side": "self"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-086",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "If",
            "cond": {
              "cond": "HasValuePair",
              "side": "friendly"
            },
            "then": [
              {
                "action": "Ready",
                "target": {
                  "type": "Legend",
                  "side": "friendly",
                  "filter": {
                    "subtype_has": "Merc"
                  },
                  "quantifier": "upto_n",
                  "n": 2,
                  "chooser": "controller",
                  "prompt": "Pepe Najarro: ready up to 2 friendly Merc Legends"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-125",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "BLOCKER"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "self",
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "iid"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          },
          {
            "action": "Discard",
            "n": 1,
            "target": {
              "bind": "d",
              "type": "CardRef",
              "zone": "hand",
              "chooser": "controller",
              "prompt": "Rita Wheeler: discard a card"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-015",
    "playCostModifier": {
      "discount": {
        "op": "count",
        "side": "self",
        "zone": "gigs",
        "filter": {
          "value_gte": 8
        }
      },
      "min": 1
    }
  },
  {
    "card_id": "WNTC-068",
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "friendly",
          "chooser": "controller",
          "prompt": "Defeat one of your Units"
        }
      },
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "opponent",
          "prompt": "Defeat one of your Units"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-010",
    "onPlay": [
      {
        "action": "GrantTempPower",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "friendly",
          "chooser": "controller",
          "prompt": "Give a friendly Unit +2 power"
        },
        "amount": 2
      }
    ]
  },
  {
    "card_id": "WNTC-091",
    "onPlay": [
      {
        "action": "GrantTempKeyword",
        "target": {
          "bind": "racer_target",
          "type": "Unit",
          "side": "friendly",
          "chooser": "controller",
          "filter": {
            "exclude_self": true,
            "cost_lte": 5
          },
          "prompt": "Valentino Street Racer: give another friendly Unit (cost ≤5) Adrenaline this turn"
        },
        "keyword": "ADRENALINE"
      }
    ]
  },
  {
    "card_id": "WNTC-070",
    "onPlay": [
      {
        "action": "Mill",
        "n": 4,
        "bind": "trashed"
      },
      {
        "action": "RecoverFromTrash",
        "target": {
          "bind": "grabbed",
          "type": "CardRef",
          "zone": "trash",
          "filter": {
            "type": "Gear",
            "in_binding": "trashed"
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "The Heist: add a Gear from among the trashed cards to your hand"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "GigValueExists",
          "side": "friendly",
          "value": {
            "op": "card_cost",
            "ref": "grabbed"
          }
        },
        "then": [
          {
            "action": "Optional",
            "prompt": "The Heist: play the Gear for free instead?",
            "body": [
              {
                "action": "PlayGearFromZone",
                "target": {
                  "from_binding": "grabbed"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-118",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "HasInZoneN",
          "side": "self",
          "zone": "hand",
          "n": 2,
          "filter": {
            "type": "Program"
          }
        },
        "then": [
          {
            "action": "Optional",
            "prompt": "Maman Brigitte: discard 2 Programs to bottom-deck an unequipped rival Unit?",
            "body": [
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "p1",
                  "type": "CardRef",
                  "zone": "hand",
                  "filter": {
                    "type": "Program"
                  },
                  "chooser": "controller"
                }
              },
              {
                "action": "Discard",
                "n": 1,
                "target": {
                  "bind": "p2",
                  "type": "CardRef",
                  "zone": "hand",
                  "filter": {
                    "type": "Program"
                  },
                  "chooser": "controller"
                }
              },
              {
                "action": "BottomDeckFromField",
                "target": {
                  "bind": "unit",
                  "type": "Unit",
                  "side": "opponent",
                  "filter": {
                    "gear_count": 0
                  },
                  "chooser": "controller"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-029",
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "filter": {
            "power_lte": 4
          },
          "prompt": "Defeat a rival unit (power ≤ 4)"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "gig_count",
            "side": "opponent"
          },
          "op": ">=",
          "rhs": {
            "op": "add",
            "args": [
              {
                "op": "gig_count",
                "side": "self"
              },
              2
            ]
          }
        },
        "then": [
          {
            "action": "Optional",
            "chooser": "controller",
            "prompt": "Defeat a second rival unit (power ≤ 4)?",
            "body": [
              {
                "action": "Defeat",
                "target": {
                  "type": "Unit",
                  "side": "opponent",
                  "chooser": "controller",
                  "filter": {
                    "power_lte": 4
                  },
                  "prompt": "Defeat a second rival unit (power ≤ 4)"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-108",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardPlayed",
          "by": "controller",
          "card": {
            "type": "Program",
            "subtype_has": "Braindance"
          }
        },
        "effect": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "chooser": "controller",
              "prompt": "Judy: give a friendly Unit +1 power this turn"
            },
            "amount": 1
          }
        ]
      },
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Judy: trash the top card of your deck (add it to hand if it's a Program)?",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "Mill",
            "n": 1,
            "bind": "milled"
          },
          {
            "action": "If",
            "cond": {
              "cond": "HasInZone",
              "side": "self",
              "zone": "trash",
              "filter": {
                "in_binding": "milled",
                "type": "Program"
              }
            },
            "then": [
              {
                "action": "Optional",
                "chooser": "controller",
                "reveal_from": "milled",
                "accept_label": "KEEP",
                "decline_label": "TRASH",
                "prompt": "Judy: add the trashed Program to your hand?",
                "body": [
                  {
                    "action": "RecoverFromTrash",
                    "target": {
                      "bind": "grabbed",
                      "type": "CardRef",
                      "zone": "trash",
                      "filter": {
                        "type": "Program",
                        "in_binding": "milled"
                      },
                      "chooser": "controller"
                    }
                  }
                ]
              }
            ],
            "else": [
              {
                "action": "AckReveal",
                "from": "milled",
                "prompt": "Judy: trashed from the top of your deck."
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-139",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "g",
          "type": "Gig",
          "side": "friendly",
          "chooser": "controller",
          "optional": true,
          "prompt": "Trust No One: choose a Gig to decrease"
        }
      },
      {
        "action": "ChooseAmount",
        "bind_to": "d",
        "min": 0,
        "max": 3,
        "prompt": "Trust No One: decrease by up to 3"
      },
      {
        "action": "DecreaseGig",
        "target": {
          "bind": "g"
        },
        "amount": {
          "op": "ref",
          "name": "d"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "GigValueExists",
          "side": "self",
          "value": 1
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-003",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Spend Johnny: a friendly Unit can attack spent rival Units this turn.",
        "cost": {
          "spend": {
            "from_self": true
          },
          "eddies": {
            "op": "sub",
            "args": [
              2,
              {
                "op": "count",
                "side": "self",
                "zone": "gigs",
                "filter": {
                  "value_gte": 8
                }
              }
            ]
          }
        },
        "effect": [
          {
            "action": "GrantTempKeyword",
            "target": {
              "bind": "u",
              "type": "Unit",
              "side": "friendly",
              "chooser": "controller",
              "prompt": "Choose a friendly Unit"
            },
            "keyword": "HASTE_VS_SPENT"
          },
          {
            "action": "If",
            "cond": {
              "cond": "BoundMatches",
              "ref": "u",
              "filter": {
                "subtype_has": "Rocker"
              }
            },
            "then": [
              {
                "action": "GrantTempPower",
                "target": {
                  "from_binding": "u"
                },
                "amount": 2
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-050",
    "statics": [
      {
        "kind": "AuraKeyword",
        "affects": {
          "side": "opponent",
          "filter": {
            "type": "Unit"
          }
        },
        "keyword": "NO_HASTE"
      }
    ]
  },
  {
    "card_id": "WNTC-042",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "gear_count",
            "from_source": true
          },
          "op": ">=",
          "rhs": 1
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWouldStealGig",
          "by": "opponent"
        },
        "condition": {
          "cond": "HasInZone",
          "side": "self",
          "zone": "hand",
          "filter": {
            "cost_eq": {
              "op": "event_field",
              "field": "value"
            }
          }
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Alt Cunningham: discard a card to stop this Gig being stolen?",
            "body": [
              {
                "action": "Discard",
                "target": {
                  "bind": "paid",
                  "type": "CardRef",
                  "zone": "hand",
                  "side": "self",
                  "chooser": "controller",
                  "filter": {
                    "cost_eq": {
                      "op": "event_field",
                      "field": "value"
                    }
                  },
                  "prompt": "Discard a card with cost equal to the Gig's value"
                }
              },
              {
                "action": "If",
                "cond": {
                  "cond": "BindingSet",
                  "name": "paid"
                },
                "then": [
                  {
                    "action": "PreventPendingSteal"
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-063",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWouldBeDefeated",
          "by": "host"
        },
        "effect": [
          {
            "action": "PlayFromZone",
            "target": {
              "bind": "revived",
              "type": "CardRef",
              "zone": "trash",
              "side": "self",
              "chooser": "controller",
              "filter": {
                "type": "Unit",
                "cost_lte": 9
              },
              "optional": true,
              "prompt": "Play a Unit with cost 9 or less from your trash for free"
            },
            "to": "field"
          },
          {
            "action": "PreventPendingDefeat"
          },
          {
            "action": "BottomDeckFromField",
            "target": {
              "from_host": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-073",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWouldBeDefeated",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "eddie_pool"
          },
          "op": ">=",
          "rhs": 1
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Jackie Welles: spend 1 €$ to be defeated instead?",
            "body": [
              {
                "action": "PayEddies",
                "n": 1,
                "bind": "paid"
              },
              {
                "action": "If",
                "cond": {
                  "cond": "BindingSet",
                  "name": "paid"
                },
                "then": [
                  {
                    "action": "PreventPendingDefeat"
                  },
                  {
                    "action": "RemoveFromGame",
                    "target": {
                      "from_self": true
                    }
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-079",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnLoseFight",
          "by": "self"
        },
        "effect": [
          {
            "action": "Defeat",
            "target": {
              "from_event": "opposing"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-084",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "mod",
            "args": [
              {
                "op": "street_cred",
                "side": "self"
              },
              2
            ]
          },
          "op": "==",
          "rhs": 0
        },
        "then": [
          {
            "action": "GrantTempKeyword",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "optional": true,
              "prompt": "Choose a rival Unit that can't ready until your next turn"
            },
            "keyword": "CANNOT_READY",
            "until": "controller_next_turn"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-116",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "1 €$, Spend: reveal the top card of your deck.",
        "cost": {
          "spend": {
            "from_self": true
          },
          "eddies": 1
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "top",
              "type": "CardRef",
              "zone": "deck",
              "side": "self",
              "chooser": "auto",
              "auto": "first",
              "optional": true
            }
          },
          {
            "action": "AckReveal",
            "from": "top"
          },
          {
            "action": "Optional",
            "prompt": "Judy Álvarez: play the revealed card for free?",
            "reveal_from": "top",
            "body": [
              {
                "action": "If",
                "cond": {
                  "cond": "BoundMatches",
                  "ref": "top",
                  "filter": {
                    "type": "Unit"
                  }
                },
                "then": [
                  {
                    "action": "PlayFromZone",
                    "target": {
                      "from_binding": "top",
                      "zone": "deck"
                    },
                    "to": "field"
                  }
                ],
                "else": [
                  {
                    "action": "If",
                    "cond": {
                      "cond": "BoundMatches",
                      "ref": "top",
                      "filter": {
                        "type": "Program"
                      }
                    },
                    "then": [
                      {
                        "action": "PlayFromZone",
                        "target": {
                          "from_binding": "top",
                          "zone": "deck"
                        },
                        "to": "trash"
                      }
                    ],
                    "else": [
                      {
                        "action": "PlayGearFromZone",
                        "target": {
                          "from_binding": "top",
                          "zone": "deck"
                        }
                      }
                    ]
                  }
                ]
              }
            ],
            "otherwise": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-135",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "HasInZone",
          "side": "self",
          "zone": "gigs",
          "filter": {
            "sides": 4,
            "value": 1
          }
        },
        "then": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "optional": true,
              "prompt": "Give a rival Unit -5 power this turn"
            },
            "amount": -5
          },
          {
            "action": "BottomDeckFromField",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "optional": true,
              "filter": {
                "power_eq": 0
              },
              "prompt": "Bottom-deck a rival Unit with power 0"
            }
          }
        ],
        "else": [
          {
            "action": "Optional",
            "prompt": "Pyramid Song: give a rival Unit -5 power? (No = bottom-deck a rival Unit with power 0)",
            "body": [
              {
                "action": "GrantTempPower",
                "target": {
                  "type": "Unit",
                  "side": "opponent",
                  "chooser": "controller",
                  "optional": true,
                  "prompt": "Give a rival Unit -5 power this turn"
                },
                "amount": -5
              }
            ],
            "otherwise": [
              {
                "action": "BottomDeckFromField",
                "target": {
                  "type": "Unit",
                  "side": "opponent",
                  "chooser": "controller",
                  "optional": true,
                  "filter": {
                    "power_eq": 0
                  },
                  "prompt": "Bottom-deck a rival Unit with power 0"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-011",
    "statics": [
      {
        "kind": "AlwaysWinsFight",
        "vs": {
          "faction": "Corpo"
        }
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWinFight",
          "by": "self",
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "iid"
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "from_self": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-021",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "ATTACK_READY_BLOCKERS",
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": ">",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-069",
    "quick": true,
    "onPlay": [
      {
        "action": "AddBadge",
        "trigger": {
          "event": "OnLoseFight",
          "by": "controller"
        },
        "effect": [
          {
            "action": "Defeat",
            "target": {
              "from_event": "opposing"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-082",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "SelfIsSpent"
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "bind": "legend",
              "type": "Legend",
              "side": "friendly",
              "face": "face_up",
              "filter": {
                "state": "spent"
              },
              "chooser": "controller",
              "prompt": "MaxTac Squadron: ready a friendly face-up Legend"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-094",
    "statics": [
      {
        "kind": "AuraKeyword",
        "affects": {
          "is": "equipped_host"
        },
        "keyword": "BLOCKER"
      },
      {
        "kind": "SoloCostTax",
        "amount": 2,
        "side": "opponent"
      }
    ]
  },
  {
    "card_id": "WNTC-102",
    "quick": true,
    "onPlay": [
      {
        "action": "GrantTempPower",
        "target": {
          "bind": "unit",
          "type": "Unit",
          "side": "friendly",
          "chooser": "controller",
          "prompt": "Synapse Burnout: choose a friendly Unit"
        },
        "amount": {
          "op": "legend_face_count",
          "side": "self",
          "face": "face_up"
        },
        "when": {
          "during_fight": true,
          "vs_type": "Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-114",
    "onPlay": [
      {
        "action": "Mill",
        "n": 3,
        "bind": "milled"
      },
      {
        "action": "RecoverFromTrash",
        "target": {
          "bind": "program",
          "type": "CardRef",
          "zone": "trash",
          "filter": {
            "type": "Program",
            "in_binding": "milled"
          },
          "chooser": "controller",
          "prompt": "Add a Program from among the trashed cards to your hand"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-129",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "host"
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-020",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "self"
        },
        "effect": [
          {
            "action": "ChooseAmount",
            "bind_to": "amt",
            "min": 0,
            "max": 5,
            "prompt": "V — Roamer of the Badlands: increase the stolen Gig by how much?"
          },
          {
            "action": "IncreaseGig",
            "target": {
              "from_event": "stolen_gigs"
            },
            "amount": {
              "op": "ref",
              "name": "amt"
            }
          }
        ]
      },
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "HasInZoneN",
          "side": "self",
          "zone": "gigs",
          "filter": {
            "value_gte": 8
          },
          "n": 2
        },
        "effect": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-040",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "GO_SOLO"
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "controller",
          "card": {
            "type": "Legend"
          }
        },
        "effect": [
          {
            "action": "If",
            "cond": {
              "cond": "Compare",
              "lhs": {
                "op": "mod",
                "args": [
                  {
                    "op": "event_field",
                    "field": "stolen_gigs[0].value"
                  },
                  2
                ]
              },
              "op": "==",
              "rhs": 0
            },
            "then": [
              {
                "action": "Draw",
                "n": 1
              }
            ],
            "else": [
              {
                "action": "RivalDiscards",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-105",
    "onPlay": [
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "both",
          "filter": {
            "state": "spent"
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "Wild in the Streets: defeat a spent Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-140",
    "onPlay": [
      {
        "action": "BottomDeckFromField",
        "target": {
          "bind": "own",
          "type": "Unit",
          "side": "friendly",
          "filter": {
            "state": "ready"
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "Unlikely Bond: bottom-deck a ready friendly Unit"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "BindingSet",
          "name": "own"
        },
        "then": [
          {
            "action": "BottomDeckFromField",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "filter": {
                "state": "spent"
              },
              "chooser": "controller",
              "optional": true,
              "prompt": "Unlikely Bond: bottom-deck a spent rival Unit"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-133",
    "onPlay": [
      {
        "action": "BottomDeckFromField",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "filter": {
            "power_is_lowest": true
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "Les Élémens: bottom-deck the rival Unit with the lowest power"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-121",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnEndTurn",
          "by": "controller"
        },
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": "<",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        },
        "effect": [
          {
            "action": "Ready",
            "target": {
              "from_self": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-049",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "self"
        },
        "condition": {
          "cond": "HostEquipsSelf"
        },
        "effect": [
          {
            "action": "RivalDiscards",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-056",
    "playCostModifier": {
      "discount": {
        "op": "count",
        "side": "self",
        "zone": "trash",
        "filter": {
          "type": "Unit"
        }
      },
      "min": 1
    }
  },
  {
    "card_id": "WNTC-032",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "friendly",
          "chooser": "controller",
          "prompt": "Gunpoint Diplomacy: choose a friendly Unit"
        }
      },
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": "<",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        },
        "then": [
          {
            "action": "Optional",
            "chooser": "opponent",
            "prompt": "Gunpoint Diplomacy: let it attack ready Units? (No = give it +3 power instead)",
            "body": [
              {
                "action": "GrantTempKeyword",
                "target": {
                  "from_binding": "u"
                },
                "keyword": "ATTACK_READY_UNITS"
              }
            ],
            "otherwise": [
              {
                "action": "GrantTempPower",
                "target": {
                  "from_binding": "u"
                },
                "amount": 3
              }
            ]
          }
        ],
        "else": [
          {
            "action": "GrantTempKeyword",
            "target": {
              "from_binding": "u"
            },
            "keyword": "ATTACK_READY_UNITS"
          },
          {
            "action": "GrantTempPower",
            "target": {
              "from_binding": "u"
            },
            "amount": 3
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-024",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnWouldBeDefeated",
          "by": "host"
        },
        "effect": [
          {
            "action": "PreventPendingDefeat"
          },
          {
            "action": "DefeatGear",
            "target": {
              "from_self": true
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-085",
    "statics": [
      {
        "kind": "LegendCallDiscount",
        "amount": 1
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnCardAttacks",
          "by": "self"
        },
        "effect": [
          {
            "action": "Discard",
            "n": 1,
            "target": {
              "bind": "dc",
              "type": "CardRef",
              "zone": "hand",
              "side": "self",
              "chooser": "controller",
              "optional": true,
              "prompt": "Panam Palmer: discard a card"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "BindingSet",
              "name": "dc"
            },
            "then": [
              {
                "action": "Draw",
                "n": {
                  "op": "legend_face_count",
                  "side": "self",
                  "face": "face_up"
                }
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-110",
    "onCall": [
      {
        "action": "Optional",
        "prompt": "Wakako Okada: give a rival Unit -2 power? (No = draw 1)",
        "body": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "optional": true,
              "prompt": "Give a rival Unit -2 power this turn"
            },
            "amount": -2
          }
        ],
        "otherwise": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Wakako Okada: spend to decrease a Gig by up to 2.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Wakako Okada: choose a Gig to decrease"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "amt",
            "min": 0,
            "max": 2,
            "prompt": "Decrease by how much?"
          },
          {
            "action": "DecreaseGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "amt"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-059",
    "statics": [
      {
        "kind": "AuraKeyword",
        "affects": {
          "is": "equipped_host"
        },
        "keyword": "ADRENALINE",
        "condition": {
          "cond": "Compare",
          "lhs": {
            "op": "gig_count",
            "side": "opponent"
          },
          "op": ">=",
          "rhs": {
            "op": "add",
            "args": [
              {
                "op": "gig_count",
                "side": "self"
              },
              2
            ]
          }
        }
      }
    ]
  },
  {
    "card_id": "WNTC-111",
    "onPlay": [
      {
        "action": "Draw",
        "n": 2
      }
    ]
  },
  {
    "card_id": "WNTC-038",
    "onCall": [
      {
        "action": "Optional",
        "prompt": "Muamar Reyes: make a friendly Unit safe from fight defeats this turn? (No = draw 1)",
        "body": [
          {
            "action": "GrantTempKeyword",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "chooser": "controller",
              "optional": true,
              "prompt": "Choose a friendly Unit that can't be defeated in a fight this turn"
            },
            "keyword": "FIGHT_IMMUNE"
          }
        ],
        "otherwise": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Muamar Reyes: spend to adjust a Gig by 1.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Muamar Reyes: choose a Gig to adjust"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "d",
            "min": -1,
            "max": 1,
            "exclude_zero": true,
            "chooser": "controller",
            "prompt": "Muamar Reyes: adjust the Gig by 1, up or down"
          },
          {
            "action": "AdjustGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "d"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-057",
    "onPlay": [
      {
        "action": "DiscountNextPlay",
        "amount": 3,
        "filter": {
          "type": "Gear",
          "subtype_has": "Cyberware"
        },
        "min": 1
      }
    ],
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnPlayPhaseStart",
          "by": "controller",
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "controller"
        },
        "effect": [
          {
            "action": "DiscountNextPlay",
            "amount": 3,
            "filter": {
              "type": "Gear",
              "subtype_has": "Cyberware"
            },
            "min": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-074",
    "onCall": [
      {
        "action": "Optional",
        "prompt": "Padre: spend a rival Unit? (No = draw 1)",
        "body": [
          {
            "action": "Spend",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "filter": {
                "state": "ready"
              },
              "chooser": "controller",
              "optional": true,
              "prompt": "Padre: spend a rival Unit"
            }
          }
        ],
        "otherwise": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Padre: spend to set a Gig to another player's Gig value.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "src",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Padre: choose the Gig to copy the value FROM"
            }
          },
          {
            "action": "SelectTarget",
            "target": {
              "bind": "dst",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "filter": {
                "opposite_side_of": "src"
              },
              "prompt": "Padre: choose the Gig to set (other player's)"
            }
          },
          {
            "action": "SetGigValue",
            "target": {
              "from_binding": "dst"
            },
            "amount": {
              "op": "gig_value",
              "ref": "src"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-096",
    "playCostModifier": {
      "discount": {
        "op": "legend_face_count",
        "side": "self",
        "face": "face_up"
      },
      "min": 1
    }
  },
  {
    "card_id": "WNTC-098",
    "onPlay": [
      {
        "action": "Spend",
        "target": {
          "type": "Unit",
          "side": "opponent",
          "quantifier": "all"
        }
      },
      {
        "action": "Defeat",
        "target": {
          "type": "Unit",
          "side": "both",
          "filter": {
            "state": "spent"
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "(Don't Fear) The Reaper: defeat a spent Unit"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-106",
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Alt: play a Program from your trash (pay its cost), then bottom-deck it.",
        "cost": {
          "eddies": 1,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "PlayFromZone",
            "target": {
              "type": "Program",
              "side": "self",
              "zone": "trash",
              "chooser": "controller"
            },
            "pay_cost": true,
            "to": "deck"
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-002",
    "onCall": [
      {
        "action": "Optional",
        "prompt": "Dexter DeShawn: give a friendly Unit +2 power? (No = draw 1)",
        "body": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "friendly",
              "chooser": "controller",
              "optional": true,
              "prompt": "Give a friendly Unit +2 power this turn"
            },
            "amount": 2
          }
        ],
        "otherwise": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ],
    "abilities": [
      {
        "kind": "spend_activated",
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Dexter DeShawn: spend to increase a Gig by up to 2.",
        "cost": {
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "g",
              "type": "Gig",
              "side": "both",
              "chooser": "controller",
              "prompt": "Dexter DeShawn: choose a Gig to increase"
            }
          },
          {
            "action": "ChooseAmount",
            "bind_to": "d",
            "min": 0,
            "max": 2,
            "prompt": "Increase by how much?"
          },
          {
            "action": "IncreaseGig",
            "target": {
              "from_binding": "g"
            },
            "amount": {
              "op": "ref",
              "name": "d"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-017",
    "statics": [
      {
        "kind": "SelfKeyword",
        "keyword": "CANNOT_ATTACK_GIGS"
      }
    ]
  },
  {
    "card_id": "WNTC-023",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "host"
        },
        "effect": [
          {
            "action": "Optional",
            "prompt": "Arasaka Emergency Radioport: look at a friendly face-down Legend?",
            "body": [
              {
                "action": "SelectTarget",
                "target": {
                  "bind": "leg",
                  "type": "Legend",
                  "side": "friendly",
                  "face": "face_down",
                  "chooser": "controller",
                  "optional": true,
                  "prompt": "Radioport: look at a face-down Legend"
                }
              },
              {
                "action": "MarkPeeked",
                "target": {
                  "from_binding": "leg"
                }
              },
              {
                "action": "If",
                "cond": {
                  "cond": "And",
                  "args": [
                    {
                      "cond": "BindingSet",
                      "name": "leg"
                    },
                    {
                      "cond": "BoundMatches",
                      "ref": "leg",
                      "filter": {
                        "any_of": [
                          {
                            "faction": "Arasaka"
                          },
                          {
                            "has_keyword": "GO_SOLO"
                          }
                        ]
                      }
                    },
                    {
                      "cond": "CanCallLegend"
                    }
                  ]
                },
                "then": [
                  {
                    "action": "Optional",
                    "prompt": "Radioport: Call that Legend for free?",
                    "body": [
                      {
                        "action": "CallLegend",
                        "target": {
                          "from_binding": "leg"
                        }
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-035",
    "onPlay": [
      {
        "action": "BindValue",
        "bind_to": "total",
        "value": {
          "op": "add",
          "args": [
            {
              "op": "count",
              "side": "self",
              "zone": "hand"
            },
            {
              "op": "count",
              "side": "opponent",
              "zone": "hand"
            }
          ]
        }
      },
      {
        "action": "Discard",
        "target": {
          "type": "CardRef",
          "zone": "hand",
          "side": "self",
          "quantifier": "all"
        }
      },
      {
        "action": "Discard",
        "target": {
          "type": "CardRef",
          "zone": "hand",
          "side": "opponent",
          "quantifier": "all"
        }
      },
      {
        "action": "Optional",
        "prompt": "Shattered Memories: draw 5?",
        "body": [
          {
            "action": "Draw",
            "n": 5
          }
        ]
      },
      {
        "action": "Optional",
        "chooser": "opponent",
        "prompt": "Shattered Memories: draw 5?",
        "body": [
          {
            "action": "Draw",
            "n": 5,
            "side": "opponent"
          }
        ]
      },
      {
        "action": "If",
        "cond": {
          "cond": "GigValueExists",
          "side": "self",
          "value": {
            "op": "ref",
            "name": "total"
          }
        },
        "then": [
          {
            "action": "Draw",
            "n": 2
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-047",
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Heywood Ripperdoc: defeat a Gear?",
        "body": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "gr",
              "type": "Gear",
              "side": "both",
              "chooser": "controller",
              "optional": true,
              "prompt": "Heywood Ripperdoc: defeat a Gear"
            }
          },
          {
            "action": "DefeatGear",
            "target": {
              "from_binding": "gr"
            }
          },
          {
            "action": "If",
            "cond": {
              "cond": "And",
              "args": [
                {
                  "cond": "BindingSet",
                  "name": "gr"
                },
                {
                  "cond": "GigValueExists",
                  "side": "self",
                  "value": {
                    "op": "card_cost",
                    "ref": "gr"
                  }
                }
              ]
            },
            "then": [
              {
                "action": "Draw",
                "n": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-080",
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "MaxTac AV: swap a friendly Gig with a rival Gig?",
        "body": [
          {
            "action": "SelectTarget",
            "target": {
              "bind": "mine",
              "type": "Gig",
              "side": "self",
              "chooser": "controller",
              "optional": true,
              "prompt": "MaxTac AV: choose your Gig"
            }
          },
          {
            "action": "SwapGig",
            "a": {
              "from_binding": "mine"
            },
            "b": {
              "type": "Gig",
              "side": "opponent",
              "chooser": "controller",
              "optional": true,
              "prompt": "MaxTac AV: choose the rival Gig"
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-126",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnStealGigs",
          "by": "controller",
          "card": {
            "type": "Unit"
          },
          "rate_limit": "first_per_turn",
          "rate_limit_scope": "iid"
        },
        "condition": {
          "cond": "And",
          "args": [
            {
              "cond": "Not",
              "arg": {
                "cond": "SourceIsSelf"
              }
            },
            {
              "cond": "Compare",
              "lhs": {
                "op": "event_field",
                "field": "stolen_gigs[0].value"
              },
              "op": "<",
              "rhs": {
                "op": "source_power"
              }
            }
          ]
        },
        "effect": [
          {
            "action": "ReadyEddie",
            "n": 2
          }
        ]
      },
      {
        "kind": "spend_activated",
        "quick": true,
        "trigger": {
          "event": "Anytime"
        },
        "prompt": "Rogue: pay 2 €$ and spend — a rival Unit loses power equal to this Unit's power.",
        "cost": {
          "eddies": 2,
          "spend": {
            "from_self": true
          }
        },
        "effect": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "chooser": "controller",
              "prompt": "Rogue: choose a rival Unit"
            },
            "amount": {
              "op": "mul",
              "args": [
                {
                  "op": "self_power"
                },
                -1
              ]
            }
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-130",
    "abilities": [
      {
        "kind": "triggered",
        "trigger": {
          "event": "OnSpent",
          "by": "host"
        },
        "effect": [
          {
            "action": "If",
            "cond": {
              "cond": "Compare",
              "lhs": {
                "op": "count",
                "side": "self",
                "zone": "deck"
              },
              "op": ">=",
              "rhs": 1
            },
            "then": [
              {
                "action": "RevealTop",
                "n": 1,
                "bind": "top"
              },
              {
                "action": "Optional",
                "reveal_from": "top",
                "accept_label": "TRASH",
                "decline_label": "KEEP",
                "prompt": "Tetratronic Rippler: trash the top card of your deck?",
                "body": [
                  {
                    "action": "TakeFromBound",
                    "from": "top",
                    "take_none": true,
                    "trash_remainder": true
                  }
                ],
                "otherwise": [
                  {
                    "action": "TakeFromBound",
                    "from": "top",
                    "take_none": true,
                    "to_top": true
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-127",
    "onPlay": [
      {
        "action": "RestrictGigSteals",
        "forbid": "below_power",
        "attacker": {
          "type": "Legend"
        },
        "until": "controller_next_turn"
      }
    ]
  },
  {
    "card_id": "WNTC-008",
    "onPlay": [
      {
        "action": "RestrictGigSteals",
        "forbid": "above_power",
        "attacker": {
          "type": "Unit"
        },
        "until": "controller_next_turn"
      }
    ]
  },
  {
    "card_id": "WNTC-137",
    "onPlay": [
      {
        "action": "SearchTopN",
        "n": 3,
        "take_up_to": {
          "op": "add",
          "args": [
            1,
            {
              "op": "count",
              "side": "self",
              "zone": "gigs",
              "filter": {
                "value": 1
              }
            }
          ]
        },
        "prompt": "Three Mouths, One Desire: add 1 card (+1 per friendly min Gig)"
      }
    ]
  },
  {
    "card_id": "WNTC-134",
    "playCostModifier": {
      "condition": {
        "cond": "Compare",
        "lhs": {
          "op": "count",
          "side": "self",
          "zone": "fixer"
        },
        "op": "==",
        "rhs": 0
      },
      "discount": 2,
      "min": 1
    },
    "onPlay": [
      {
        "action": "Optional",
        "prompt": "Nocturne: draw 2? (No = choose another effect)",
        "body": [
          {
            "action": "Draw",
            "n": 2
          }
        ],
        "otherwise": [
          {
            "action": "Optional",
            "prompt": "Nocturne: a Unit can't attack until your next turn? (No = a friendly Legend solos for -2 €$ this turn)",
            "body": [
              {
                "action": "GrantTempKeyword",
                "target": {
                  "type": "Unit",
                  "side": "both",
                  "chooser": "controller",
                  "optional": true,
                  "prompt": "Nocturne: choose a Unit that can't attack until your next turn"
                },
                "keyword": "CANNOT_ATTACK",
                "until": "controller_next_turn"
              }
            ],
            "otherwise": [
              {
                "action": "DiscountGoSolo",
                "target": {
                  "type": "Legend",
                  "side": "friendly",
                  "face": "face_up",
                  "filter": {
                    "has_keyword": "GO_SOLO"
                  },
                  "chooser": "controller",
                  "optional": true,
                  "prompt": "Nocturne: choose a Legend to solo for -2 €$ this turn"
                },
                "amount": 2,
                "min": 1
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-031",
    "quick": true,
    "onPlay": [
      {
        "action": "DefeatGear",
        "target": {
          "type": "Gear",
          "side": "opponent",
          "filter": {
            "power_lte": 2
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "Detonate: defeat a rival Gear with power 2 or less"
        }
      }
    ]
  },
  {
    "card_id": "WNTC-081",
    "playCostModifier": {
      "discount": {
        "op": "count",
        "side": "opponent",
        "zone": "field"
      },
      "min": 1
    }
  },
  {
    "card_id": "WNTC-100",
    "onPlay": [
      {
        "action": "SelectTarget",
        "target": {
          "bind": "u",
          "type": "Unit",
          "side": "opponent",
          "chooser": "controller",
          "optional": true,
          "prompt": "Memory Relapse: spend a rival Unit"
        }
      },
      {
        "action": "Spend",
        "target": {
          "from_binding": "u"
        }
      },
      {
        "action": "GrantTempKeyword",
        "target": {
          "from_binding": "u"
        },
        "keyword": "CANNOT_READY",
        "until": "controller_next_turn"
      },
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "mod",
            "args": [
              {
                "op": "street_cred",
                "side": "self"
              },
              2
            ]
          },
          "op": "==",
          "rhs": 0
        },
        "then": [
          {
            "action": "Draw",
            "n": 1
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-090",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "CanCallLegend"
        },
        "then": [
          {
            "action": "Optional",
            "prompt": "Tyger's Whisper: Call a Legend for free?",
            "body": [
              {
                "action": "CallLegend"
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "card_id": "WNTC-104",
    "playCostModifier": {
      "condition": {
        "cond": "Compare",
        "lhs": {
          "op": "gig_count",
          "side": "opponent"
        },
        "op": ">=",
        "rhs": {
          "op": "add",
          "args": [
            {
              "op": "gig_count",
              "side": "self"
            },
            2
          ]
        }
      },
      "discount": 2,
      "min": 3
    },
    "onPlay": [
      {
        "action": "PlayFromZone",
        "target": {
          "type": "Unit",
          "side": "self",
          "zone": "trash",
          "filter": {
            "cost_lte": 3
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "We Gotta Live Together: play a Unit (cost ≤3) from your trash"
        },
        "to": "field"
      },
      {
        "action": "PlayFromZone",
        "target": {
          "type": "Unit",
          "side": "self",
          "zone": "trash",
          "filter": {
            "cost_lte": 3
          },
          "chooser": "controller",
          "optional": true,
          "prompt": "We Gotta Live Together: play a second Unit (cost ≤3) from your trash"
        },
        "to": "field"
      }
    ]
  },
  {
    "card_id": "WNTC-138",
    "onPlay": [
      {
        "action": "If",
        "cond": {
          "cond": "Compare",
          "lhs": {
            "op": "street_cred",
            "side": "self"
          },
          "op": "<",
          "rhs": {
            "op": "street_cred",
            "side": "opponent"
          }
        },
        "then": [
          {
            "action": "GrantTempPower",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "quantifier": "all"
            },
            "amount": -5
          },
          {
            "action": "BottomDeckFromField",
            "target": {
              "type": "Unit",
              "side": "opponent",
              "quantifier": "all",
              "filter": {
                "power_eq": 0
              }
            }
          }
        ],
        "else": [
          {
            "action": "Optional",
            "prompt": "Towerfall: give all rival Units -5 power? (No = bottom-deck all rival Units with power 0)",
            "body": [
              {
                "action": "GrantTempPower",
                "target": {
                  "type": "Unit",
                  "side": "opponent",
                  "quantifier": "all"
                },
                "amount": -5
              }
            ],
            "otherwise": [
              {
                "action": "BottomDeckFromField",
                "target": {
                  "type": "Unit",
                  "side": "opponent",
                  "quantifier": "all",
                  "filter": {
                    "power_eq": 0
                  }
                }
              }
            ]
          }
        ]
      }
    ]
  }
]
;
});
define("data/cards.json", function(module, exports, require){
module.exports=[
  {
    "url": "https://cyberpunktcg.com/cards/v-streetkid?printing=3fc63c58-5954-4744-a5af-047bfc5cb159",
    "name": "V: Streetkid",
    "subname": "Streetkid",
    "type": "Legend",
    "subtype": "Merc",
    "cost": 5,
    "power": 6,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Trash 3. Then, add 1 BRAINDANCE Program from your trash to your hand.\n{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-005a",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": true,
    "image": "/images/WNTC-005a.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/royce-psycho-on-the-edge?printing=3e2e228b-dbfb-484b-b82d-6972ff184aab",
    "name": "Royce: Psycho on the Edge",
    "subname": "Psycho on the Edge",
    "type": "Legend",
    "subtype": "Maelstrom, Ganger",
    "cost": 6,
    "power": 6,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)\nDuring your turn, this Legend has +2 power for each of its equipped Gear.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-004",
    "illustrated_by": "Michal Ivan",
    "eddie": true,
    "image": "/images/WNTC-004.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/yorinobu-arasaka-embracing-destruction?printing=f70b75b5-aa2f-4c2d-b8c3-01fcb2a670ec",
    "name": "Yorinobu Arasaka: Embracing Destruction",
    "subname": "Embracing Destruction",
    "type": "Legend",
    "subtype": "Arasaka, Corpo",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "The first time a friendly ARASAKA Unit attacks each turn, draw 1. Then, if you have less than 20 ☆ (Street Cred), discard 1.",
    "set": "Embracing Power — Retail Starter Deck (EMBRACINGPOWERRETAILSTARTERDECK)",
    "number": "EP-001",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/EP-001.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/swordwise-huscle?printing=1c053198-187e-49ab-a9e0-0661b4c3b337",
    "name": "Swordwise Huscle",
    "subname": null,
    "type": "Unit",
    "subtype": "Merc",
    "cost": 3,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Attack} If this Unit has power 5+, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-019",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": false,
    "image": "/images/WNTC-019.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/el-sombrero-n-la-venganza-lenta?printing=94180516-28a6-4f5c-b79e-de38a95ed47b",
    "name": "El Sombrerón: La Venganza Lenta",
    "subname": "La Venganza Lenta",
    "type": "Unit",
    "subtype": "Ganger, Valentino",
    "cost": 5,
    "power": 4,
    "ram": 4,
    "keywords": null,
    "rules_text": "{Attack} You may pay 2 €$. If you do, this Unit gains power equal to a friendly max Gig this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-009",
    "illustrated_by": "Rafael de Latorre & Clonerh",
    "eddie": false,
    "image": "/images/WNTC-009.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/kerry-eurodyne-the-last-rockerboy?printing=c26c7db6-f540-4073-ab33-b09335631764",
    "name": "Kerry Eurodyne: The Last Rockerboy",
    "subname": "The Last Rockerboy",
    "type": "Unit",
    "subtype": "Rocker, Samurai",
    "cost": 4,
    "power": 5,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Spend} If you control a Gig with 8+ value, draw 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-012",
    "illustrated_by": "Bogna Gawrońska",
    "eddie": false,
    "image": "/images/WNTC-012.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/meredith-stout-stone-cold-corpo?printing=5939771d-bdcc-4b42-aea4-376311189e93",
    "name": "Meredith Stout: Stone Cold Corpo",
    "subname": "Stone Cold Corpo",
    "type": "Unit",
    "subtype": "Corpo, Militech",
    "cost": 4,
    "power": 5,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Blocker}\nThis Unit has +2 power while fighting a Legend.\nWhen a Rival adjusts or swaps 1 or more friendly Gigs, you may add a card from your trash to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-014",
    "illustrated_by": "Daniel Valaisis",
    "eddie": false,
    "image": "/images/WNTC-014.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/mantis-blades?printing=7ffa8ba4-f187-4ba0-a719-fa8ebf45a03b",
    "name": "Mantis Blades",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 1,
    "power": 2,
    "ram": 1,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\n\"One cut, one kill.\"",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-025",
    "illustrated_by": "Ricardo Padierne Silvera",
    "eddie": true,
    "image": "/images/WNTC-025.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/satori-sword-of-saburo?printing=11a8fed4-5401-4cfc-901b-ab9b5b94d0ab",
    "name": "Satori: Sword of Saburo",
    "subname": "Sword of Saburo",
    "type": "Gear",
    "subtype": "Arasaka, Weapon",
    "cost": 2,
    "power": 2,
    "ram": 1,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nWhen this Unit wins a fight against a rival Unit, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-026",
    "illustrated_by": "Ivan Shavrin",
    "eddie": true,
    "image": "/images/WNTC-026.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/dum-dum-maelstrom-triggerman?printing=aaac486c-dbfd-4137-b373-24a2df29522c",
    "name": "Dum Dum: Maelstrom Triggerman",
    "subname": "Maelstrom Triggerman",
    "type": "Legend",
    "subtype": "Ganger, Maelstrom",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} You may defeat a friendly Gear. If you do, draw 2. Otherwise, draw 1.\n{Quick} 1 €$, {Spend} Give a friendly Unit +1 power this turn for each of its equipped Gear.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-036",
    "illustrated_by": "Łukasz Poller",
    "eddie": true,
    "image": "/images/WNTC-036.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/river-ward-detective-on-the-hunt?printing=b3895f75-e147-49b0-a6d8-6fb35b356b2e",
    "name": "River Ward: Detective on the Hunt",
    "subname": "Detective on the Hunt",
    "type": "Legend",
    "subtype": "NCPD",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} {Spend} Play a Gear with cost 2 or less from your hand for free.\nWhen a friendly equipped Unit is defeated, search the top 2 cards of your deck and trash 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-039",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-039.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/viktor-vektor-sit-down-and-relax?printing=7d539173-4022-402e-a9f4-100338935fd2",
    "name": "Viktor Vektor: Sit Down and Relax",
    "subname": "Sit Down and Relax",
    "type": "Legend",
    "subtype": "Ripperdoc",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Search the top 5 cards of your deck. Reveal up to 2 Gears with cost 2 or less and add them to your hand. Bottom-deck the rest in a random order.",
    "set": "The Heist — Retail Starter Deck (THEHEISTRETAILSTARTERDECK)",
    "number": "HEIST-001",
    "illustrated_by": "Envar",
    "eddie": true,
    "image": "/images/HEIST-001.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/secondhand-bombus?printing=fcbb6d58-6666-4bd3-8ff0-64930fb0f422",
    "name": "Secondhand Bombus",
    "subname": null,
    "type": "Unit",
    "subtype": "Drone, Zetatech",
    "cost": 2,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-053",
    "illustrated_by": "Luca Claretti",
    "eddie": false,
    "image": "/images/WNTC-053.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/hanako-arasaka-in-a-gilded-cage?printing=7386d22f-1065-4043-a6c4-9cee6256fe8a",
    "name": "Hanako Arasaka: In a Gilded Cage",
    "subname": "In a Gilded Cage",
    "type": "Unit",
    "subtype": "Arasaka, Corpo, Netrunner",
    "cost": 4,
    "power": 1,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Search the top 4 cards of your deck. Reveal any number of cards with cost equal to any friendly Gig values and add them to your hand. Bottom-deck the rest.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-046",
    "illustrated_by": "Daniel Valaisis",
    "eddie": false,
    "image": "/images/WNTC-046.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/t-bug-amateur-philosopher?printing=e2e3d98d-0159-4a79-b543-e37264f23118",
    "name": "T-Bug: Amateur Philosopher",
    "subname": "Amateur Philosopher",
    "type": "Unit",
    "subtype": "Merc, Netrunner",
    "cost": 4,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Defeated} Look at all friendly face-down Legends. Then, you may Call a Legend for free. (You can only Call a Legend once per turn.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-055",
    "illustrated_by": "Łukasz Poller",
    "eddie": false,
    "image": "/images/WNTC-055.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/caliber-totentanz-s-top-dog?printing=4b5dc479-0db1-46dd-859f-e7dc34d50f03",
    "name": "Caliber: Totentanz's Top Dog",
    "subname": "Totentanz's Top Dog",
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 5,
    "power": 5,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Defeat a rival Unit with cost 2 or less.\n{Defeated} A Rival discards 1. If the card's cost equals the value of a friendly Gig, that Rival discards 1 more.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-044",
    "illustrated_by": "André Lima Araújo & Chris O'Halloran",
    "eddie": false,
    "image": "/images/WNTC-044.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/jackie-welles-ride-or-die-choom?printing=12d44604-ad7b-4e82-b517-9edb0be44427",
    "name": "Jackie Welles: Ride or Die Choom",
    "subname": "Ride or Die Choom",
    "type": "Unit",
    "subtype": "Merc, Valentino",
    "cost": 6,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Attack} Give this Unit +2 power this turn for each friendly Gig with an even value.\n{Defeated} Draw 1 for each friendly Gig with an odd value.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-048",
    "illustrated_by": "Ilya Kuvshinov",
    "eddie": false,
    "image": "/images/WNTC-048.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/adam-smasher-metal-over-meat?printing=d23e322f-ad60-431d-b33e-1e8a813248ff",
    "name": "Adam Smasher: Metal Over Meat",
    "subname": "Metal Over Meat",
    "type": "Unit",
    "subtype": "Arasaka, Merc",
    "cost": 9,
    "power": 15,
    "ram": 6,
    "keywords": null,
    "rules_text": "{Play} Defeat all other Units.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-041",
    "illustrated_by": "Dardo Studios",
    "eddie": false,
    "image": "/images/WNTC-041.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/kiroshi-optics?printing=ec3368a9-79f1-4dfc-9cf7-1cb464ec1c88",
    "name": "Kiroshi Optics",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 1,
    "power": 1,
    "ram": 1,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\n{Attack} Look at a friendly face-down Legend. (Don't reveal it.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-061",
    "illustrated_by": "CD Projekt Red",
    "eddie": true,
    "image": "/images/WNTC-061.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/mandibular-upgrade?printing=219b7a29-0f8b-4750-bc46-0f39eec6721b",
    "name": "Mandibular Upgrade",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 1,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\n{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-062",
    "illustrated_by": "Lea Leonowicz",
    "eddie": true,
    "image": "/images/WNTC-062.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/gorilla-arms?printing=e1959b9e-d32d-43be-94c3-a595809e0c28",
    "name": "Gorilla Arms",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 4,
    "power": 3,
    "ram": 3,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nThe first time this Unit steals 1 or more Gigs each turn, steal a rival Gig with a value not shared by a friendly Gig.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-060",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": true,
    "image": "/images/WNTC-060.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/afterparty-at-lizzie-s?printing=d53925ee-df55-4b71-8ca0-13ec3ede2076",
    "name": "Afterparty at Lizzie's",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance, Mox",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "Adjust a Gig by up to 1. If you control 2 or more Gigs with different values, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-065",
    "illustrated_by": "Alicja Użarowska",
    "eddie": true,
    "image": "/images/WNTC-065.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/cyberpsychosis?printing=5aafe80b-7c7d-4060-8677-a2881a21dd72",
    "name": "Cyberpsychosis",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 3,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} Give an equipped Unit +3 power this turn for each of its equipped Gears. If that Unit steals or fights, defeat it at the end of this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-067",
    "illustrated_by": "Michal Ivan",
    "eddie": true,
    "image": "/images/WNTC-067.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/goro-takemura-hands-unclean?printing=2ba68619-7050-44c5-b0ce-b32d48b8f40f",
    "name": "Goro Takemura: Hands Unclean",
    "subname": "Hands Unclean",
    "type": "Legend",
    "subtype": "Arasaka, Corpo",
    "cost": 5,
    "power": 7,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)\n{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)",
    "set": "Embracing Power — Retail Starter Deck (EMBRACINGPOWERRETAILSTARTERDECK)",
    "number": "EP-012",
    "illustrated_by": "Bad Moon Studio",
    "eddie": true,
    "image": "/images/EP-012.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/goro-takemura-vengeful-bodyguard?printing=0f6e52f0-511f-4ae9-a380-5e718b26e58a",
    "name": "Goro Takemura: Vengeful Bodyguard",
    "subname": "Vengeful Bodyguard",
    "type": "Legend",
    "subtype": "Arasaka, Corpo",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} 1 €$, {Spend} Give a friendly Unit with cost 4 or less {Blocker} this turn. If you control a value-pair of Gigs, also give it +1 power this turn.\nWhen a friendly Unit uses {Blocker}, you may discard 1. If you do, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-071",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-071.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/panam-palmer-nomad-cavalry?printing=6e4ee31b-82d1-421c-b658-ba3f79520365",
    "name": "Panam Palmer: Nomad Cavalry",
    "subname": "Nomad Cavalry",
    "type": "Legend",
    "subtype": "Aldecado, Merc, Nomad",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "2 €$, {Spend} Move a Gear from this Legend to an unequipped friendly Unit. If you do, ready that Unit.\nAt the end of your turn, if 5 or more friendly Units and/or Legends are equipped, ready them.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-075",
    "illustrated_by": "Łukasz Poller",
    "eddie": true,
    "image": "/images/WNTC-075.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/saburo-arasaka-stubborn-patriarch?printing=6ac7adce-01af-4b5b-956b-698eda0bed14",
    "name": "Saburo Arasaka: Stubborn Patriarch",
    "subname": "Stubborn Patriarch",
    "type": "Legend",
    "subtype": "Arasaka, Corpo",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Friendly ARASAKA Units have +1 power while attacking.\n(Units steal an extra Gig for every 10 power.)",
    "set": "Embracing Power — Retail Starter Deck (EMBRACINGPOWERRETAILSTARTERDECK)",
    "number": "EP-013",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/EP-013.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/corpo-security?printing=80dcc139-d31d-4b89-86ff-cdbdd2664953",
    "name": "Corpo Security",
    "subname": null,
    "type": "Unit",
    "subtype": "Corpo",
    "cost": 2,
    "power": 2,
    "ram": 1,
    "keywords": null,
    "rules_text": "This Unit can't attack.\n{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-076",
    "illustrated_by": "CD PROJEKT RED",
    "eddie": false,
    "image": "/images/WNTC-076.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/emergency-atlus?printing=9c18b6ae-765d-4244-8de4-e382c4767de1",
    "name": "Emergency Atlus",
    "subname": null,
    "type": "Unit",
    "subtype": "Trauma Team, Vehicle, Zetatech",
    "cost": 3,
    "power": 4,
    "ram": 1,
    "keywords": null,
    "rules_text": "\"Grab the policyholder, leave the rest for the city meatwagon.\"",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-077",
    "illustrated_by": "Robert Sammelin",
    "eddie": false,
    "image": "/images/WNTC-077.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/riding-nomad?printing=1ee3ba07-86b0-4309-be55-4b4698f700b8",
    "name": "Riding Nomad",
    "subname": null,
    "type": "Unit",
    "subtype": "Nomad",
    "cost": 5,
    "power": 4,
    "ram": 4,
    "keywords": null,
    "rules_text": "{Adrenaline} (This Unit can attack the turn it's played.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-087",
    "illustrated_by": "Michal Ivan",
    "eddie": false,
    "image": "/images/WNTC-087.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/sandevistan?printing=97de62e2-3fea-4324-8367-87d1f1d674ed",
    "name": "Sandevistan",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 3,
    "power": 2,
    "ram": 3,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nAt the end of your turn, ready this Unit or Legend.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-095",
    "illustrated_by": "CD Projekt Red",
    "eddie": true,
    "image": "/images/WNTC-095.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/corporate-surveillance?printing=d3dc7194-a545-4588-9702-b094c27ce359",
    "name": "Corporate Surveillance",
    "subname": null,
    "type": "Program",
    "subtype": "Corpo",
    "cost": 2,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "Spend a rival Unit with cost 4 or less.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-097",
    "illustrated_by": "John Liew",
    "eddie": true,
    "image": "/images/WNTC-097.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/v-corporate-exile?printing=4a5591f9-743e-4186-8deb-560971bb3f82",
    "name": "V: Corporate Exile",
    "subname": "Corporate Exile",
    "type": "Legend",
    "subtype": "Corpo, Merc",
    "cost": 5,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. When it leaves the field, remove it from the game.)",
    "set": "The Heist — Retail Starter Deck (THEHEISTRETAILSTARTERDECK)",
    "number": "HEIST-012",
    "illustrated_by": "Envar",
    "eddie": true,
    "image": "/images/HEIST-012.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/alt-cunningham-soulkiller-architect?printing=cb23a651-dd1d-48f8-aca3-8d33fef79fdd",
    "name": "Alt Cunningham: Soulkiller Architect",
    "subname": "Soulkiller Architect",
    "type": "Legend",
    "subtype": "Merc, Netrunner",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "1 €$, {Spend} Play a Program from your trash. Bottom-deck it after you play it. (You still pay its cost.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-106",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-106.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/evelyn-parker-beautiful-enigma?printing=ba766c1d-d929-4a22-bc91-7400784536c8",
    "name": "Evelyn Parker: Beautiful Enigma",
    "subname": "Beautiful Enigma",
    "type": "Legend",
    "subtype": "Doll",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "When a friendly CORPO or GANGER Unit steals 1 or more Gigs, ready 1 Eddie.\n1 €$, {Spend} A rival Unit must attack next turn if it can.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-107",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-107.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/jackie-welles-pour-one-out-for-me?printing=a33d3324-fe48-4a9f-80a8-8545a0a4727f",
    "name": "Jackie Welles: Pour One Out For Me",
    "subname": "Pour One Out For Me",
    "type": "Legend",
    "subtype": "Merc",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "The first time you play a Blue Unit or Blue Gear each turn, you may decrease a friendly Gig by up to 2. If it becomes a min Gig, draw 1.",
    "set": "The Heist — Retail Starter Deck (THEHEISTRETAILSTARTERDECK)",
    "number": "HEIST-011",
    "illustrated_by": "Envar",
    "eddie": true,
    "image": "/images/HEIST-011.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/evelyn-parker-scheming-siren?printing=7d174619-2183-4058-a89a-082c6b7b5a5c",
    "name": "Evelyn Parker: Scheming Siren",
    "subname": "Scheming Siren",
    "type": "Unit",
    "subtype": "Doll",
    "cost": 2,
    "power": 0,
    "ram": 3,
    "keywords": null,
    "rules_text": "{Attack} Draw 1. Then, if you have more ☆ (Street Cred) than a Rival, discard 1.\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-113",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": false,
    "image": "/images/WNTC-113.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/mt0d12-flathead?printing=5f0d9dac-2547-4ecb-896e-0c603968422a",
    "name": "MT0D12 Flathead",
    "subname": null,
    "type": "Unit",
    "subtype": "Drone, Militech",
    "cost": 5,
    "power": 7,
    "ram": 3,
    "keywords": null,
    "rules_text": "If you have less ☆ (Street Cred) than a Rival, this Unit can't be blocked.",
    "set": "The Heist — Retail Starter Deck (THEHEISTRETAILSTARTERDECK)",
    "number": "HEIST-015",
    "illustrated_by": "Federico Sabbatini",
    "eddie": true,
    "image": "/images/HEIST-015.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/placide-voodoo-sentinel?printing=81c55c1f-362e-4ffd-8f9b-4162b298dbd5",
    "name": "Placide: Voodoo Sentinel",
    "subname": "Voodoo Sentinel",
    "type": "Unit",
    "subtype": "Ganger, Netrunner, Voodoo Boys",
    "cost": 8,
    "power": 10,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} {Attack} You may discard 1 Program. If you do, bottom-deck a rival Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-123",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-123.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/dying-night-v-s-pistol?printing=2b1b6268-193f-4b9e-a63c-0cbc200d6db7",
    "name": "Dying Night: V's Pistol",
    "subname": "V's Pistol",
    "type": "Gear",
    "subtype": "Merc, Weapon",
    "cost": 2,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\n{Attack} Decrease a Gig by up to 2. At the end of your turn, if this Unit is named \"V\", ready 2 Eddies.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-128",
    "illustrated_by": "Ivan Shavrin",
    "eddie": true,
    "image": "/images/WNTC-128.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/floor-it?printing=91f9d30c-f74d-4be4-8505-52f05d309c92",
    "name": "Floor It",
    "subname": null,
    "type": "Program",
    "subtype": "Merc, Quickhack",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Quick} Give a rival Unit -1 power this turn. Draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-132",
    "illustrated_by": "DOFRESH",
    "eddie": true,
    "image": "/images/WNTC-132.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/royce-don-t-call-me-simon?printing=b749ce16-1b44-47d8-bce4-4fd373007a5c",
    "name": "Royce: Don't Call Me Simon",
    "subname": "Don't Call Me Simon",
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 5,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Defeat a rival Unit with power 2 or less. If you have more ☆ (Street Cred) than a Rival, defeat a rival Unit with power 3 or less instead.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-016",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-016.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/carnage-at-the-colosseum?printing=36128749-4cb1-440d-b4de-4fd463cc2f5c",
    "name": "Carnage at the Colosseum",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance, Extreme",
    "cost": 6,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Play this Program for -1 €$ for each friendly Gig with 8+ value, to a minimum of 1 €$.\nDefeat a rival Unit with less power than a friendly Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-030",
    "illustrated_by": "Matías Bergara",
    "eddie": true,
    "image": "/images/WNTC-030.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/sandayu-oda-hanako-s-guardian?printing=f452a0ca-3204-48d5-8565-ec746f27959b",
    "name": "Sandayu Oda: Hanako's Guardian",
    "subname": "Hanako's Guardian",
    "type": "Unit",
    "subtype": "Arasaka, Corpo",
    "cost": 7,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Spend a rival Unit for each friendly value-pair of Gigs.\nThis Unit can attack rival Units the turn it's played.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-088",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-088.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/chrome-reverie?printing=3f0319b8-e315-4e71-85b7-147a5b8ceba5",
    "name": "Chrome Reverie",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 3,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "A rival Unit can't attack until your next turn. If you control a min Gig, you may Call a Legend for free. (You can only Call a Legend once per turn.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-131",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-131.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maman-brigitte-spirit-of-death?printing=8a7131eb-e1dd-46d6-84f6-2de315aee975",
    "name": "Maman Brigitte: Spirit of Death",
    "subname": "Spirit of Death",
    "type": "Unit",
    "subtype": "Mystic, Netrunner, Voodoo Boys",
    "cost": 5,
    "power": 3,
    "ram": 4,
    "keywords": null,
    "rules_text": "{Play} You may discard 2 Programs. If you do, bottom-deck a rival unequipped Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-118",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": false,
    "image": "/images/WNTC-118.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/zetatech-faceplate?printing=79cdc9a5-d94d-4df4-9f88-aa02fb0357b3",
    "name": "Zetatech Faceplate",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware, Zetatech",
    "cost": 2,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nWhen this Unit or Legend is spent, adjust a Gig by up to 1. Then, if you control 3 or more Gigs with different values, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-064",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-064.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/gilded-mato-n?printing=846b55b4-5e12-44b6-a204-53bd8c862888",
    "name": "Gilded Matón",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Valentino",
    "cost": 4,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} You may defeat a friendly Gear. If you do, defeat a rival Unit with cost 3 or less.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-045",
    "illustrated_by": "Josan Gonzalez (Deathburger)",
    "eddie": false,
    "image": "/images/WNTC-045.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/peace-offering?printing=8570122a-52aa-4a6b-8d72-4c8848df0f9b",
    "name": "Peace Offering",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "You may set a Gig's value to the value of another Gig. Then, if you control a value-pair, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-101",
    "illustrated_by": "Mattia De Iulis",
    "eddie": true,
    "image": "/images/WNTC-101.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/modded-kusanagi?printing=50e8101a-3d0e-45ea-9444-22007f7f9cb0",
    "name": "Modded Kusanagi",
    "subname": null,
    "type": "Unit",
    "subtype": "Tyger Claws, Vehicle",
    "cost": 6,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Adrenaline} (This Unit can attack the turn it's played.)\nAt the end of your turn, return this Unit to its owner's hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-120",
    "illustrated_by": "Łukasz Poller",
    "eddie": false,
    "image": "/images/WNTC-120.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/wraith-marauders?printing=0944037e-5b14-4332-b345-7935924c2125",
    "name": "Wraith Marauders",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Nomad, Raffen Shiv",
    "cost": 5,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "When this Unit steals a Gig, ready another friendly Unit with power equal to the Gig's value.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-092",
    "illustrated_by": "Daniel Valaisis",
    "eddie": false,
    "image": "/images/WNTC-092.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/all-is-lost?printing=d1a3c0e0-e0e7-418d-afb4-e6e43400c42e",
    "name": "All is Lost",
    "subname": null,
    "type": "Program",
    "subtype": "Zetatech",
    "cost": 1,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Trash 3. Add a Unit from among them to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-027",
    "illustrated_by": "Fabrizio De Tommaso",
    "eddie": true,
    "image": "/images/WNTC-027.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/offduty-malfini?printing=fbefb447-34a3-4d53-9b23-d1bf141f8eec",
    "name": "Offduty Malfini",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Voodoo Boys",
    "cost": 4,
    "power": 5,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Spend this Unit and a rival Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-051",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": false,
    "image": "/images/WNTC-051.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/bootleg-black-sapphire-show?printing=decc76ed-f5ed-4f02-90d7-e01e2a3975e0",
    "name": "Bootleg Black Sapphire Show",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 5,
    "power": null,
    "ram": 4,
    "keywords": null,
    "rules_text": "Sell the top card of your deck.\nIf you control a Gig with an even value and a Gig with an odd value, draw 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-066",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-066.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/psycho-squad?printing=d7e0e2e5-6e22-4b45-9e91-50936773e2e1",
    "name": "Psycho Squad",
    "subname": null,
    "type": "Unit",
    "subtype": "NCPD",
    "cost": 4,
    "power": 6,
    "ram": 1,
    "keywords": null,
    "rules_text": "[Flavour] Their protocol stops at “shoot first.”",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-124",
    "illustrated_by": "Kieran McKeown & Giada Marchisio",
    "eddie": false,
    "image": "/images/WNTC-124.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/adam-smasher-ender-of-legends?printing=a9c1137e-2e33-4293-9dcc-9351c9a0bbee",
    "name": "Adam Smasher: Ender of Legends",
    "subname": "Ender of Legends",
    "type": "Legend",
    "subtype": "Arasaka, Merc",
    "cost": 9,
    "power": 9,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)\n{Play} Defeat a rival Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-001",
    "illustrated_by": "Michał Dziekan",
    "eddie": true,
    "image": "/images/WNTC-001.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/minotaur?printing=19587d4f-6d47-44fe-b4da-99743e2742f7",
    "name": "Minotaur",
    "subname": null,
    "type": "Unit",
    "subtype": "Arasaka, Drone, Militech",
    "cost": 7,
    "power": 9,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} If you have more ☆ (Street Cred) than a Rival, defeat a rival Unit with power 5 or less.",
    "set": "Embracing Power — Retail Starter Deck (EMBRACINGPOWERRETAILSTARTERDECK)",
    "number": "EP-003",
    "illustrated_by": "CD Projekt Red",
    "eddie": false,
    "image": "/images/EP-003.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/take-control?printing=bc1401d4-5b9b-495a-853e-0a22a11f6f4c",
    "name": "Take Control",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 2,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} A rival Unit steals 1 fewer Gig this turn. If that Unit is an AI, DRONE, or VEHICLE, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-103",
    "illustrated_by": "RUDCEF",
    "eddie": true,
    "image": "/images/WNTC-103.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/sketchy-ripper?printing=12f0398c-bcc3-4944-af72-ac2ae9f36761",
    "name": "Sketchy Ripper",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Ripperdoc, Scavenger",
    "cost": 2,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Attack} Search the top 3 cards of your deck. Reveal a Gear and add it to your hand. Bottom-deck the rest.\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-054",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-054.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/lizzy-wizzy-delicate-weapon?printing=7072a2d2-ec4f-4575-909e-15a107dfef79",
    "name": "Lizzy Wizzy: Delicate Weapon",
    "subname": "Delicate Weapon",
    "type": "Unit",
    "subtype": "Rocker",
    "cost": 5,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} You may play a Program with cost 3 or less from your hand or trash for free. Bottom-deck it after you play it.\n{Blocker}",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-117",
    "illustrated_by": "CD Projekt Red",
    "eddie": false,
    "image": "/images/WNTC-117.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/6th-street-recruits?printing=756f3e53-9ff3-4c01-9f33-bb27a1cd5957",
    "name": "6th Street Recruits",
    "subname": null,
    "type": "Unit",
    "subtype": "6th Street, Ganger",
    "cost": 4,
    "power": 6,
    "ram": 1,
    "keywords": null,
    "rules_text": "When a friendly Unit steals a d6, increase a Gig by up to 6.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-006",
    "illustrated_by": "Daniel Valaisis",
    "eddie": false,
    "image": "/images/WNTC-006.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/overwatch-panam-s-gift?printing=336131d1-3bc8-4b39-b893-5fce9be8ce7f",
    "name": "Overwatch: Panam's Gift",
    "subname": "Panam's Gift",
    "type": "Gear",
    "subtype": "Weapon",
    "cost": 4,
    "power": 4,
    "ram": 4,
    "keywords": null,
    "rules_text": "{Quick} 1 €$, {Spend} Discard 1. Defeat a spent rival Unit with cost equal to or less than the discarded card's cost.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-093",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-093.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/misty-olszewski-mender-of-broken-spirits?printing=17252514-02ba-4d0d-a9cc-3590cee528af",
    "name": "Misty Olszewski: Mender of Broken Spirits",
    "subname": "Mender of Broken Spirits",
    "type": "Unit",
    "subtype": "Mystic",
    "cost": 3,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "This Unit can't attack.\nAt the end of your turn, choose a card type. Then, reveal the top card of your deck. If it's the chosen type, add it to your hand and ready 1 Eddie. Otherwise, trash it.\n(Card types include Unit, Gear, and Program.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-119",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-119.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/mox-inciters?printing=354fd7d3-070d-4767-989c-5b3efbd9f30d",
    "name": "Mox Inciters",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Mox",
    "cost": 3,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} A rival Unit must attack next turn if it can.\n{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-122",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-122.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/rebecca-having-a-moment?printing=71a35836-e604-4d98-ab56-58bfb4581033",
    "name": "Rebecca: Having a Moment",
    "subname": "Having a Moment",
    "type": "Legend",
    "subtype": null,
    "cost": null,
    "power": null,
    "ram": null,
    "keywords": null,
    "rules_text": null,
    "set": "Set 1 Promos (PRM01)",
    "number": "PRM01-005",
    "illustrated_by": "Narupiti Harunsong",
    "eddie": false,
    "image": "/images/PRM01-005.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/kerry-eurodyne-axe-attitude-audience?printing=e54e06c0-3f9c-412a-8dea-942eebecd687",
    "name": "Kerry Eurodyne: Axe, Attitude, Audience",
    "subname": "Axe, Attitude, Audience",
    "type": "Legend",
    "subtype": "Rocker, Samurai",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "When you roll in a Gig from your fixer area, you may ignore the result and reroll it once.\nWhen you roll a min or max value on a Gig, draw 1. If it's a d20, draw 3 instead.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-037",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-037.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/la-llorona-ghost-of-the-past?printing=e3d1d8a0-1d53-4c85-84ca-66439fd3639a",
    "name": "La Llorona: Ghost of the Past",
    "subname": "Ghost of the Past",
    "type": "Unit",
    "subtype": "Ganger, Valentino",
    "cost": 3,
    "power": 3,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)\nWhen this Unit uses {Blocker}, increase a Gig by up to 3.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-013",
    "illustrated_by": "Jesus Hervás",
    "eddie": false,
    "image": "/images/WNTC-013.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/saul-bright-stormrider?printing=60e476b4-51ab-4b10-8861-a8362b4232d7",
    "name": "Saul Bright: Stormrider",
    "subname": "Stormrider",
    "type": "Unit",
    "subtype": "Aldecado, Nomad",
    "cost": 8,
    "power": 14,
    "ram": 2,
    "keywords": null,
    "rules_text": "Other friendly Units have +2 power while attacking.\nAt the end of your turn, ready up to 3 friendly Units.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-089",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-089.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/yorinobu-arasaka-steel-dragon?printing=c057ccc4-bb15-4efd-8115-8d223568134b",
    "name": "Yorinobu Arasaka: Steel Dragon",
    "subname": "Steel Dragon",
    "type": "Unit",
    "subtype": "Arasaka, Corpo",
    "cost": 7,
    "power": 9,
    "ram": 3,
    "keywords": null,
    "rules_text": "{Play} You may play a Unit with cost 4 or less from your hand or trash for free. It can attack rival Units this turn.\nThe first time an ARASAKA Unit is defeated each turn, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-022",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-022.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/screw-lovelorn-fool?printing=a7117b0f-74ab-44b5-87fb-de267d0f2164",
    "name": "Screw: Lovelorn Fool",
    "subname": "Lovelorn Fool",
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 5,
    "power": 7,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Defeated} Add another Unit from your trash to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-018",
    "illustrated_by": "Rion Chow",
    "eddie": false,
    "image": "/images/WNTC-018.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/industrial-assembly?printing=9103b5db-bf95-4385-8941-308cb0353c9a",
    "name": "Industrial Assembly",
    "subname": null,
    "type": "Program",
    "subtype": "Arasaka, Braindance",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "Increase a Gig by up to 4. If you control a Gig with 8+ value, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-033",
    "illustrated_by": "Alexander Dudar",
    "eddie": true,
    "image": "/images/WNTC-033.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/over-the-edge?printing=f1cf4133-45ef-4de5-abfc-757de1613731",
    "name": "Over the Edge",
    "subname": null,
    "type": "Program",
    "subtype": "Merc",
    "cost": 3,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Defeat a Unit with power equal to or less than the value of a friendly d20.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-034",
    "illustrated_by": "Roberto Ricci",
    "eddie": true,
    "image": "/images/WNTC-034.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/dexter-deshawn-one-last-chance?printing=e2f38541-ecc9-41dc-ae15-164171391bff",
    "name": "Dexter DeShawn: One Last Chance",
    "subname": "One Last Chance",
    "type": "Unit",
    "subtype": "Fixer",
    "cost": 3,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} {Attack} Adjust a Gig by up to 1.\n{Defeated} If your ☆ (Street Cred) differs from a Rival's by 10+, draw 2.",
    "set": "The Heist — Retail Starter Deck (THEHEISTRETAILSTARTERDECK)",
    "number": "HEIST-002",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/HEIST-002.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/viktor-vektor-you-might-feel-a-little-pinch?printing=4eca7fcd-85c1-43d0-8a07-4227312ab0db",
    "name": "Viktor Vektor: You Might Feel a Little Pinch",
    "subname": "You Might Feel a Little Pinch",
    "type": "Unit",
    "subtype": "Ripperdoc",
    "cost": 3,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Play a CYBERWARE Gear with cost 2 or less from your trash for free. Equip it only to another friendly Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-058",
    "illustrated_by": "Łukasz Poller",
    "eddie": false,
    "image": "/images/WNTC-058.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/field-operator?printing=876dfa5c-6df4-4930-b284-f2c466e6b90c",
    "name": "Field Operator",
    "subname": null,
    "type": "Unit",
    "subtype": "Arasaka, Corpo, Techie",
    "cost": 3,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} If your ☆ (Street Cred) is an even number, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-078",
    "illustrated_by": "Michal Ivan",
    "eddie": false,
    "image": "/images/WNTC-078.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/goro-takemura-losing-his-way?printing=42e03e7a-923d-4f2b-8d79-191e69873947",
    "name": "Goro Takemura: Losing His Way",
    "subname": "Losing His Way",
    "type": "Unit",
    "subtype": "Arasaka, Corpo",
    "cost": 4,
    "power": 4,
    "ram": 3,
    "keywords": null,
    "rules_text": "{Attack} If all friendly Legends are face-up, this Unit has +5 power this turn.",
    "set": "Embracing Power — Retail Starter Deck (EMBRACINGPOWERRETAILSTARTERDECK)",
    "number": "EP-017",
    "illustrated_by": "Ilya Kuvshinov",
    "eddie": false,
    "image": "/images/EP-017.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/nadia-fighting-through-grief?printing=4bab255b-763a-4762-b5e2-430316526b8a",
    "name": "Nadia: Fighting Through Grief",
    "subname": "Fighting Through Grief",
    "type": "Unit",
    "subtype": "Medtech, Trauma Team",
    "cost": 6,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "If a Rival controls more Gigs than you, this Unit can attack their Gig area the turn it's played.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-083",
    "illustrated_by": "Miguel Valderrama",
    "eddie": false,
    "image": "/images/WNTC-083.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/sasha-yakovleva-won-t-let-you-down?printing=2647f881-5a7e-4ffb-b231-6574dc531f43",
    "name": "Sasha Yakovleva: Won't Let You Down",
    "subname": "Won't Let You Down",
    "type": "Legend",
    "subtype": "Maine's Crew, Merc, Netrunner",
    "cost": 5,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo}\n{Attack} Reveal the top card of your deck and add it to your hand. This Unit gains power equal to that card's cost this turn.\n{Defeated} A Rival discards 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-109",
    "illustrated_by": "Łukasz Poller",
    "eddie": true,
    "image": "/images/WNTC-109.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/delamain-cab?printing=5b9cdefa-29f4-4a3a-a426-eea46302ef60",
    "name": "Delamain Cab",
    "subname": null,
    "type": "Unit",
    "subtype": "Vehicle",
    "cost": 4,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "At the end of your turn, if this Unit stole a Gig this turn, ready 1 Eddie.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-112",
    "illustrated_by": "CD PROJEKT RED",
    "eddie": false,
    "image": "/images/WNTC-112.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/reboot-optics?printing=fb096d3f-48eb-47c0-a065-81b39691e12f",
    "name": "Reboot Optics",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 2,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} The next time a rival Unit fights this turn, it doesn't defeat the opposing friendly Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-136",
    "illustrated_by": "Miguel Valderrama",
    "eddie": true,
    "image": "/images/WNTC-136.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/jacked-in-voodoo-boy?printing=8e2f2d0c-0e92-4744-a510-a9c7ac371d81",
    "name": "Jacked-In Voodoo Boy",
    "subname": null,
    "type": "Unit",
    "subtype": "Netrunner, Voodoo Boys",
    "cost": 2,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "This Unit can't attack unless you played a Program this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-115",
    "illustrated_by": "Josan Gonzalez (Deathburger)",
    "eddie": false,
    "image": "/images/WNTC-115.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/augmented-negotiators?printing=a195323a-e29e-4c05-8e6c-7f1638c8264c",
    "name": "Augmented Negotiators",
    "subname": null,
    "type": "Unit",
    "subtype": "Arasaka, Corpo",
    "cost": 3,
    "power": 2,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)\nWhen this Unit uses {Blocker}, a Rival discards 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-043",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": false,
    "image": "/images/WNTC-043.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/fool-on-the-hill?printing=7751b719-978b-44b1-a82f-b2881d3a416e",
    "name": "Fool on the Hill",
    "subname": null,
    "type": "Program",
    "subtype": "Merc",
    "cost": 2,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Reveal the top 2 cards of your deck. A Rival chooses whether you add them to your hand or trash them. If you trash them, draw 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-099",
    "illustrated_by": "DOFRESH",
    "eddie": true,
    "image": "/images/WNTC-099.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/appetite-for-destruction?printing=f274789d-69f2-4acf-a511-f728c67d1a13",
    "name": "Appetite for Destruction",
    "subname": null,
    "type": "Program",
    "subtype": "Ganger",
    "cost": 3,
    "power": null,
    "ram": 4,
    "keywords": null,
    "rules_text": "The next time a friendly Unit wins a fight by 3+ power this turn, it also steals a Gig.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-028",
    "illustrated_by": "Miguel Valderrama & Jason Wordie",
    "eddie": true,
    "image": "/images/WNTC-028.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/hanako-arasaka-daughter-of-the-emperor?printing=2c4a77e8-0fda-4ec1-9519-1d15e0f172b3",
    "name": "Hanako Arasaka: Daughter of the Emperor",
    "subname": "Daughter of the Emperor",
    "type": "Legend",
    "subtype": "Arasaka, Corpo, Netrunner",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Spend} Swap a friendly Gig with a rival Gig.\nAt the start of your turn, draw 1 for each friendly value-pair of Gigs.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-072",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-072.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/pepe-najarro-working-doubles?printing=0de81196-f1d3-4fd0-ae6a-062dae3f3f2c",
    "name": "Pepe Najarro: Working Doubles",
    "subname": "Working Doubles",
    "type": "Unit",
    "subtype": "Valentino",
    "cost": 4,
    "power": 6,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Attack} If you control a value-pair of Gigs, ready up to 2 MERC Legends in your Legends area.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-086",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": false,
    "image": "/images/WNTC-086.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/rita-wheeler-no-stupid-questions?printing=5d795b32-9ad8-4c94-abd4-d01e389db389",
    "name": "Rita Wheeler: No Stupid Questions",
    "subname": "No Stupid Questions",
    "type": "Unit",
    "subtype": "Ganger, Mox",
    "cost": 4,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)\nThe first time this Unit is spent each turn, draw 1, then discard 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-125",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": false,
    "image": "/images/WNTC-125.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/octant?printing=089df0e6-0000-4e6c-b6d3-d9119466b624",
    "name": "Octant",
    "subname": null,
    "type": "Unit",
    "subtype": "Drone, Militech, Zetatech",
    "cost": 7,
    "power": 8,
    "ram": 4,
    "keywords": null,
    "rules_text": "Play this Unit for -1 €$ for each friendly Gig with 8+ value, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-015",
    "illustrated_by": "CD Projekt Red",
    "eddie": false,
    "image": "/images/WNTC-015.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/live-with-the-aftermath?printing=f931c82e-a382-4f60-808c-5910ac9850be",
    "name": "Live with the Aftermath",
    "subname": null,
    "type": "Program",
    "subtype": "Plan",
    "cost": 3,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Each player defeats one of their Units.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-068",
    "illustrated_by": "DOFRESH",
    "eddie": true,
    "image": "/images/WNTC-068.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/japantown-jonin?printing=30619097-d9d7-42fe-bf4c-cd4ae822792d",
    "name": "Japantown Jonin",
    "subname": null,
    "type": "Unit",
    "subtype": "Tyger Claws",
    "cost": 2,
    "power": 0,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Give a friendly Unit +2 power this turn.\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-010",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-010.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/valentino-street-racer?printing=dc15db71-3443-4de0-b988-c62601bae5e1",
    "name": "Valentino Street Racer",
    "subname": null,
    "type": "Unit",
    "subtype": "Valentino, Vehicle",
    "cost": 3,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Give another friendly Unit with cost 5 or less {Adrenaline} this turn. (A Unit with Adrenaline can attack the turn it's played.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-091",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-091.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/the-heist?printing=a1e2c25e-fb27-458f-984d-df422f879664",
    "name": "The Heist",
    "subname": null,
    "type": "Program",
    "subtype": "Merc",
    "cost": 2,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Trash 4. Add a Gear from among them to your hand. If that Gear's cost equals the value of a friendly Gig, you may play it for free instead.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-070",
    "illustrated_by": "Dilara Özden",
    "eddie": true,
    "image": "/images/WNTC-070.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/bonnie-and-clyde?printing=26d60270-1b43-4af3-a8b7-1c3db9675cfa",
    "name": "Bonnie and Clyde",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 3,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Defeat a rival Unit with power 4 or less. You may defeat 2 instead if a Rival controls at least 2 Gigs more than you.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-029",
    "illustrated_by": "Rion Chow",
    "eddie": true,
    "image": "/images/WNTC-029.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/judy-a-lvarez-braindance-maestro?printing=8d0ad645-ac9a-4ecb-93d0-4c2061a4c477",
    "name": "Judy Álvarez: Braindance Maestro",
    "subname": "Braindance Maestro",
    "type": "Legend",
    "subtype": "Ganger, Mox, Techie",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "When you play a BRAINDANCE Program, give a friendly Unit +1 power this turn.\n{Spend} Trash the top card of your deck. If it's a Program, you may add it to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-108",
    "illustrated_by": "Gautier Viller",
    "eddie": true,
    "image": "/images/WNTC-108.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/trust-no-one?printing=70a2a18e-05c2-4a49-9236-e33b2c9819a5",
    "name": "Trust No One",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "Decrease a Gig by up to 3. Then, if you control a min Gig, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-139",
    "illustrated_by": "Jesús Hervás",
    "eddie": true,
    "image": "/images/WNTC-139.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/johnny-silverhand-rocking-renegade?printing=a8a7d286-0c66-4f01-aca7-45570474d9e4",
    "name": "Johnny Silverhand: Rocking Renegade",
    "subname": "Rocking Renegade",
    "type": "Legend",
    "subtype": "Merc, Rocker, Samurai",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "2 €$, {Spend} A friendly Unit can attack spent rival Units the turn it's played. If it's a ROCKER Unit, also give it +2 power this turn. This effect costs -1 €$ for each friendly Gig with 8+ value.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-003",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-003.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maxtac-suppression-team?printing=47f55164-e5da-494e-9d55-02bd0b7f97c1",
    "name": "MaxTac Suppression Team",
    "subname": null,
    "type": "Unit",
    "subtype": "NCPD",
    "cost": 5,
    "power": 7,
    "ram": 1,
    "keywords": null,
    "rules_text": "Rival Units can't attack the turn they're played.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-050",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-050.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/alt-cunningham-mother-of-daemons?printing=e782dd02-a136-4bf8-b04b-328c65b84f19",
    "name": "Alt Cunningham: Mother of Daemons",
    "subname": "Mother of Daemons",
    "type": "Unit",
    "subtype": "Merc, Netrunner",
    "cost": 7,
    "power": 8,
    "ram": 3,
    "keywords": null,
    "rules_text": "When a friendly equipped Unit or Legend is spent, draw 1.\nWhen a rival Unit would steal a Gig, you may discard 1 with cost equal to that Gig's value. If you do, the Gig isn't stolen.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-042",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-042.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/the-relic-experimental-biochip?printing=38d14168-c182-4a34-a3b2-1b8380ab6635",
    "name": "The Relic: Experimental Biochip",
    "subname": "Experimental Biochip",
    "type": "Gear",
    "subtype": "Arasaka, Cyberware",
    "cost": 5,
    "power": 3,
    "ram": 4,
    "keywords": null,
    "rules_text": "{Defeated} Play another Unit with cost 9 or less from your trash for free. Then, bottom-deck this Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-063",
    "illustrated_by": "Dardo Studios",
    "eddie": true,
    "image": "/images/WNTC-063.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/jackie-welles-mama-s-favorite?printing=9f61ebda-53fd-4b23-8383-d0e0bd32b847",
    "name": "Jackie Welles: Mama's Favorite",
    "subname": "Mama's Favorite",
    "type": "Legend",
    "subtype": "Merc",
    "cost": 6,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)\nIf a friendly Unit would be defeated, you may spend 1 €$ to defeat this Legend instead. (Remove it from the game.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-073",
    "illustrated_by": "Daniel Valaisis",
    "eddie": true,
    "image": "/images/WNTC-073.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maelstrom-zealots?printing=43e5568f-a609-4eff-8502-e81ba9134d2c",
    "name": "Maelstrom Zealots",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 4,
    "power": 0,
    "ram": 1,
    "keywords": null,
    "rules_text": "When this Unit loses a fight, defeat the opposing rival Unit.\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-079",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-079.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/pacifica-netrunner?printing=b43f5006-7388-4189-81ff-343b5428305b",
    "name": "Pacifica Netrunner",
    "subname": null,
    "type": "Unit",
    "subtype": "Netrunner",
    "cost": 4,
    "power": 1,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} If your ☆ (Street Cred) is an even number, a rival Unit can't ready until your next turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-084",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-084.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/judy-a-lvarez-nothing-to-doubt?printing=dcfe8370-9abf-4395-b50b-efea505609ba",
    "name": "Judy Álvarez: Nothing to Doubt",
    "subname": "Nothing to Doubt",
    "type": "Unit",
    "subtype": "Ganger, Mox, Techie",
    "cost": 6,
    "power": 6,
    "ram": 5,
    "keywords": null,
    "rules_text": "1 €$, {Spend} Reveal the top card of your deck. You may play it for free. Otherwise, add it to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-116",
    "illustrated_by": "Ilya Kuvshinov",
    "eddie": false,
    "image": "/images/WNTC-116.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/pyramid-song?printing=3b1d0570-bb8e-4ea5-9ec7-c698d9c9f94d",
    "name": "Pyramid Song",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 3,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Choose one effect. If a friendly d4 is a min Gig, choose both instead.\nGive a rival Unit -5 power this turn. // Bottom-deck a rival Unit with power 0.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-135",
    "illustrated_by": "Elizaveta Kazakova",
    "eddie": true,
    "image": "/images/WNTC-135.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/valentino-guerrera?printing=67b82386-5cb0-4ae7-b940-ac0d982b773c",
    "name": "Valentino Guerrera",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Valentino",
    "cost": 3,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "If you have more ☆ (Street Cred) than a Rival, this Unit can attack ready Units with {Blocker}.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-021",
    "illustrated_by": "Michał Dziekan",
    "eddie": false,
    "image": "/images/WNTC-021.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/johnny-silverhand-never-stop-fighting?printing=14ab188f-2ce3-4790-8823-5a352371ff1f",
    "name": "Johnny Silverhand: Never Stop Fighting",
    "subname": "Never Stop Fighting",
    "type": "Unit",
    "subtype": "Merc, Rocker, Samurai",
    "cost": 6,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "The first time this Unit wins a fight each turn, ready it.\nThis Unit wins all fights against CORPO Units.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-011",
    "illustrated_by": "Łukasz Poller",
    "eddie": false,
    "image": "/images/WNTC-011.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/safety-override?printing=5d987aa8-baed-45b2-986c-a21e04a53331",
    "name": "Safety Override",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 2,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "{Quick} The next time a friendly Unit loses a fight this turn, defeat the opposing rival Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-069",
    "illustrated_by": "Miguel Valderrama",
    "eddie": true,
    "image": "/images/WNTC-069.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maxtac-squadron?printing=22b276f4-7cf6-4b14-a220-8368a0839287",
    "name": "MaxTac Squadron",
    "subname": null,
    "type": "Unit",
    "subtype": "NCPD",
    "cost": 3,
    "power": 4,
    "ram": 3,
    "keywords": null,
    "rules_text": "At the end of your turn, if this Unit is spent, ready a friendly face-up Legend.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-082",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": false,
    "image": "/images/WNTC-082.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/riot-shield?printing=ce570725-0de7-438a-a9c8-33074a7180ba",
    "name": "Riot Shield",
    "subname": null,
    "type": "Gear",
    "subtype": "Weapon",
    "cost": 2,
    "power": 1,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\n{Blocker} (You may spend this Unit to redirect a rival Unit's attack to it instead.)\nRivals must pay +2 €$ to use {Go Solo}.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-094",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": true,
    "image": "/images/WNTC-094.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/synapse-burnout?printing=4277845b-1209-46df-8353-8fd36f56148a",
    "name": "Synapse Burnout",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 1,
    "power": null,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Quick} A friendly Unit has +1 power for each friendly face-up Legend while fighting rival Units this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-102",
    "illustrated_by": "Michal Ivan",
    "eddie": true,
    "image": "/images/WNTC-102.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/hacked-corpo?printing=7dc71978-0995-4b93-9ba3-83d1118c3c4b",
    "name": "Hacked Corpo",
    "subname": null,
    "type": "Unit",
    "subtype": "AI, Corpo",
    "cost": 4,
    "power": 3,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Play} Trash 3. Add a Program from among them to your hand.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-114",
    "illustrated_by": "Luke Poller",
    "eddie": false,
    "image": "/images/WNTC-114.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/netwatch-netdriver?printing=07f119d6-8fb2-4b23-9862-818a7e941010",
    "name": "NetWatch Netdriver",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware, Netrunner, Netwatch",
    "cost": 3,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nWhen this Unit or Legend is spent, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-129",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-129.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/v-roamer-of-the-badlands?printing=c1747b7d-de5c-43eb-a4ed-b632f1861712",
    "name": "V: Roamer of the Badlands",
    "subname": "Roamer of the Badlands",
    "type": "Unit",
    "subtype": "Merc, Nomad",
    "cost": 5,
    "power": 6,
    "ram": 2,
    "keywords": null,
    "rules_text": "When this Unit steals a Gig, increase it by up to 5.\nAt the end of your turn, if you control 2 or more Gigs with 8+ value, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-020",
    "illustrated_by": "Dardo Studios",
    "eddie": false,
    "image": "/images/WNTC-020.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/animals-wrecker?printing=7514dd38-6e2d-43dd-9715-6b3a32615382",
    "name": "Animals Wrecker",
    "subname": null,
    "type": "Unit",
    "subtype": "Animal, Ganger",
    "cost": 6,
    "power": 10,
    "ram": 3,
    "keywords": null,
    "rules_text": "[Flavour Text] Takes a lot of juice to break bones like they do.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-007",
    "illustrated_by": "Michal Ivan",
    "eddie": false,
    "image": "/images/WNTC-007.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/rogue-amendiares-preem-solo?printing=2dd7547d-5098-4082-a98b-f39a583a222f",
    "name": "Rogue Amendiares: Preem Solo",
    "subname": "Preem Solo",
    "type": "Legend",
    "subtype": "Merc",
    "cost": 7,
    "power": 7,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Go Solo} (Pay this Legend's cost to play it as a ready Unit. It can attack this turn. If it leaves the field, remove it from the game.)\nWhen a friendly Legend steals a Gig, if its value is even, draw 1. If its value is odd, a Rival discards 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-040",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": true,
    "image": "/images/WNTC-040.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/rockn-rockerboy?printing=07aaea5c-5aef-466e-956a-2e68930669c0",
    "name": "Rockn' Rockerboy",
    "subname": null,
    "type": "Unit",
    "subtype": "Rocker",
    "cost": 5,
    "power": 8,
    "ram": 1,
    "keywords": null,
    "rules_text": "[Flavor] Scream your throat raw for something. Anything.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-052",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-052.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/wild-in-the-streets?printing=54f0308f-8fb2-4861-a414-c15ca24426c3",
    "name": "Wild in the Streets",
    "subname": null,
    "type": "Program",
    "subtype": "Ganger",
    "cost": 5,
    "power": null,
    "ram": 4,
    "keywords": null,
    "rules_text": "Defeat a spent Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-105",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": true,
    "image": "/images/WNTC-105.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/unlikely-bond?printing=b21f86a3-cb77-44a3-bf94-4c5e068ac2c8",
    "name": "Unlikely Bond",
    "subname": null,
    "type": "Program",
    "subtype": "Maelstrom, Mox",
    "cost": 4,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Bottom-deck a ready friendly Unit. If you do, bottom-deck a spent rival Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-140",
    "illustrated_by": "Fabrizio De Tommaso",
    "eddie": true,
    "image": "/images/WNTC-140.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/les-e-le-mens?printing=14a0b813-d5e3-46e6-a001-aebbd3a95f11",
    "name": "Les Élémens",
    "subname": null,
    "type": "Program",
    "subtype": "Corpo",
    "cost": 5,
    "power": null,
    "ram": 4,
    "keywords": null,
    "rules_text": "Bottom-deck a Rival's lowest-power Unit. (If there are multiple, choose 1.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-133",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": true,
    "image": "/images/WNTC-133.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/modded-muramasa?printing=3bd6767b-ef0c-47dd-9f47-d00112a74111",
    "name": "Modded Muramasa",
    "subname": null,
    "type": "Unit",
    "subtype": "Vehicle",
    "cost": 5,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "At the end of your turn, if you have less ☆ (Street Cred) than a Rival, ready this Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-121",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-121.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/gunpoint-diplomacy?printing=efc5dfdd-f393-4bbe-a7bc-ac959ba1e6bc",
    "name": "Gunpoint Diplomacy",
    "subname": null,
    "type": "Program",
    "subtype": "Ganger, Plan",
    "cost": 4,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Give a friendly Unit these effects. If you have less ☆ (Street Cred) than a Rival, they instead choose one effect for you.\nThe next time this Unit attacks this turn, it may attack ready Units. // Give this Unit +3 power this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-032",
    "illustrated_by": "Rafael de Latorre",
    "eddie": true,
    "image": "/images/WNTC-032.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maelstrom-goons?printing=e14bdd12-1214-4104-bfdd-ae023c21527c",
    "name": "Maelstrom Goons",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 3,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "When this Unit steals a Gig, if it's equipped, a Rival discards 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-049",
    "illustrated_by": "Alexander Dudar",
    "eddie": false,
    "image": "/images/WNTC-049.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/trauma-team-operatives?printing=0d6c1f36-628b-4631-a96d-2000f6fb054e",
    "name": "Trauma Team Operatives",
    "subname": null,
    "type": "Unit",
    "subtype": "Medtech, Trauma Team",
    "cost": 6,
    "power": 7,
    "ram": 2,
    "keywords": null,
    "rules_text": "Play this Unit for -1 €$ for each Unit in your trash, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-056",
    "illustrated_by": "Michal Ivan",
    "eddie": false,
    "image": "/images/WNTC-056.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/deadman-transmitter?printing=32957075-42ff-47e3-8252-e78877ef61f7",
    "name": "Deadman Transmitter",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware, Trauma Team",
    "cost": 3,
    "power": 1,
    "ram": 3,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nIf this Unit would be defeated, defeat its \"DEADMAN TRANSMITTER\" instead.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-024",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-024.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/panam-palmer-strength-through-family?printing=9231f9ff-1ba5-4c4f-bd78-70e0780b58e5",
    "name": "Panam Palmer: Strength Through Family",
    "subname": "Strength Through Family",
    "type": "Unit",
    "subtype": "Aldecado, Merc, Nomad",
    "cost": 6,
    "power": 6,
    "ram": 4,
    "keywords": null,
    "rules_text": "During your turn, you may Call a Legend for free.\n{Attack} Discard 1. If you do, draw 1 for each friendly face-up Legend.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-085",
    "illustrated_by": "Ilya Kuvshinov",
    "eddie": false,
    "image": "/images/WNTC-085.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/wakako-okada-peace-and-harmony?printing=8f7a7d0b-5935-4732-a9ba-76b19467d5a0",
    "name": "Wakako Okada: Peace and Harmony",
    "subname": "Peace and Harmony",
    "type": "Legend",
    "subtype": "Fixer, Tyger Claws",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Choose one effect.\nGive a rival Unit -2 power this turn. // Draw 1.\n{Spend}: Decrease a Gig by up to 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-110",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-110.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/adrenaline-converter?printing=535df2a9-d2af-463c-85dd-dafe67cab8fb",
    "name": "Adrenaline Converter",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware, Medtech",
    "cost": 2,
    "power": 3,
    "ram": 4,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nIf a Rival controls at least 2 more Gigs than you, this Unit has {Adrenaline}. (This Unit can attack the turn it's played.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-059",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-059.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/delamain-rideshare-ai?printing=c7eba3a0-63cb-4311-988e-d487a7c0841a",
    "name": "Delamain: Rideshare AI",
    "subname": "Rideshare AI",
    "type": "Unit",
    "subtype": "AI",
    "cost": 3,
    "power": 0,
    "ram": 3,
    "keywords": null,
    "rules_text": "{Play} Draw 2.\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-111",
    "illustrated_by": "Łukasz Wiktorzak",
    "eddie": false,
    "image": "/images/WNTC-111.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/muamar-reyes-el-capita-n?printing=dbbf4a6c-340d-4356-81ad-776940a7ee32",
    "name": "Muamar Reyes: El Capitán",
    "subname": "El Capitán",
    "type": "Legend",
    "subtype": "Fixer",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Choose one effect.\nA friendly Unit can't be defeated in a fight this turn. // Draw 1.\n{Spend} Adjust a Gig by 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-038",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-038.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/viktor-vektor-drop-your-illusions?printing=2285cd3a-7010-4ba4-b23a-ba40aba296f9",
    "name": "Viktor Vektor: Drop Your Illusions",
    "subname": "Drop Your Illusions",
    "type": "Unit",
    "subtype": "Ripperdoc",
    "cost": 5,
    "power": 5,
    "ram": 2,
    "keywords": null,
    "rules_text": "Play your first CYBERWARE Gear each turn for -3 €$, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-057",
    "illustrated_by": "TOPDOG Entertainment",
    "eddie": false,
    "image": "/images/WNTC-057.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/padre-man-of-the-cross?printing=c7f0583f-2493-4e1f-9967-977bc0c6fa15",
    "name": "Padre: Man of the Cross",
    "subname": "Man of the Cross",
    "type": "Legend",
    "subtype": "Fixer, Ganger, Valentino",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Choose one effect.\nSpend a rival Unit. // Draw 1.\n{Spend} Set a player's Gig to the same value as another player's Gig.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-074",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-074.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/zetatech-berserk?printing=8b8bcfcd-37c8-4bca-8c25-17a3b3363349",
    "name": "Zetatech Berserk",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware, Zetatech",
    "cost": 6,
    "power": 3,
    "ram": 2,
    "keywords": null,
    "rules_text": "Play this Gear for -1 €$ for each friendly face-up Legend, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-096",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-096.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/don-t-fear-the-reaper?printing=e96d3167-5115-4c82-9b35-546cba0aaead",
    "name": "(Don't Fear) The Reaper",
    "subname": null,
    "type": "Program",
    "subtype": "Samurai",
    "cost": 7,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Spend all rival Units. Then, defeat a spent Unit.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-098",
    "illustrated_by": "Alex Eckman-Lawn",
    "eddie": true,
    "image": "/images/WNTC-098.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/dexter-deshawn-off-the-grid?printing=9a298f42-3a9f-4510-b2fd-9cf1b34ade27",
    "name": "Dexter DeShawn: Off the Grid",
    "subname": "Off the Grid",
    "type": "Legend",
    "subtype": "Fixer",
    "cost": null,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Call} Choose one effect.\nGive a friendly Unit +2 power this turn. // Draw 1.\n{Spend}: Increase a Gig by up to 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-002",
    "illustrated_by": "Envar",
    "eddie": true,
    "image": "/images/WNTC-002.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/ruthless-lowlife?printing=e1b674d0-4ac7-4523-be19-809308871d49",
    "name": "Ruthless Lowlife",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Maelstrom",
    "cost": 2,
    "power": 4,
    "ram": 1,
    "keywords": null,
    "rules_text": "This Unit can only attack rival Units. (It can't attack Gig areas.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-017",
    "illustrated_by": "Jeffrey Alan Love",
    "eddie": false,
    "image": "/images/WNTC-017.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/chrome-fang?printing=40db55a6-0220-4cb9-8854-0e23f7cb91f8",
    "name": "Chrome Fang",
    "subname": null,
    "type": "Unit",
    "subtype": "Ganger, Netrunner, Tyger Claws",
    "cost": 5,
    "power": 6,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Play} Until your next turn, rival Units can't steal friendly Gigs with value higher than their power.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-008",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": false,
    "image": "/images/WNTC-008.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/arasaka-emergency-radioport?printing=d2da65d5-fdaf-44f4-a692-a5672d2c1cca",
    "name": "Arasaka Emergency Radioport",
    "subname": null,
    "type": "Gear",
    "subtype": "Arasaka, Cyberware",
    "cost": 2,
    "power": 2,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nWhen this Unit or Legend is spent, you may look at a friendly face-down Legend. If that Legend is ARASAKA or has {Go Solo}, you may Call it for free. (You may only Call a Legend once per turn.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-023",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-023.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/shattered-memories?printing=3401c7cf-45c5-4fe4-a883-284a9334262d",
    "name": "Shattered Memories",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 4,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Each player discards their hand and may draw 5.\nIf the total number of discarded cards equals the value of a friendly Gig, draw 2.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-035",
    "illustrated_by": "Max Fiumara",
    "eddie": true,
    "image": "/images/WNTC-035.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/heywood-ripperdoc?printing=2fc5ac93-dae5-4af5-a813-77abc0cc8dfd",
    "name": "Heywood Ripperdoc",
    "subname": null,
    "type": "Unit",
    "subtype": "Ripperdoc",
    "cost": 6,
    "power": 8,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Play} You may defeat a Gear. If its cost equals the value of a friendly Gig, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-047",
    "illustrated_by": "Łukasz Poller",
    "eddie": false,
    "image": "/images/WNTC-047.png",
    "color": "Yellow"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maxtac-av?printing=f1fa787d-e936-42a8-b42f-14999e722793",
    "name": "MaxTac AV",
    "subname": null,
    "type": "Unit",
    "subtype": "NCPD, Vehicle",
    "cost": 5,
    "power": 8,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} You may swap a friendly Gig with a rival Gig.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-080",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": false,
    "image": "/images/WNTC-080.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/rogue-amendiares-queen-of-the-afterlife?printing=3193a6bd-3e99-4501-9c5c-8d5ea32c779c",
    "name": "Rogue Amendiares: Queen of the Afterlife",
    "subname": "Queen of the Afterlife",
    "type": "Unit",
    "subtype": "Fixer, Merc",
    "cost": 5,
    "power": 4,
    "ram": 2,
    "keywords": null,
    "rules_text": "The first time another friendly Unit steals a Gig with value less than its power each turn, ready 2 Eddies.\n{Quick} 2 €$,  {Spend} A rival Unit loses power equal to this Unit's power this turn.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-126",
    "illustrated_by": "Mooncolony",
    "eddie": false,
    "image": "/images/WNTC-126.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/tetratronic-rippler?printing=576f82ff-3c4d-4637-aa91-2773de43bbc8",
    "name": "Tetratronic Rippler",
    "subname": null,
    "type": "Gear",
    "subtype": "Cyberware",
    "cost": 1,
    "power": 1,
    "ram": 2,
    "keywords": null,
    "rules_text": "(Equip to a friendly Unit or face-up Legend.)\nWhen this Unit or Legend is spent, search the top card of your deck. You may trash it. (Otherwise, keep it on the top of your deck.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-130",
    "illustrated_by": "ADIA",
    "eddie": true,
    "image": "/images/WNTC-130.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/westbrook-netrunner?printing=5801d086-7e87-4645-95e2-68239230098d",
    "name": "Westbrook Netrunner",
    "subname": null,
    "type": "Unit",
    "subtype": "Netrunner",
    "cost": 4,
    "power": 5,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Play} Until your next turn, rival Legends can't steal friendly Gigs with value less than their power.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-127",
    "illustrated_by": "ADIA",
    "eddie": false,
    "image": "/images/WNTC-127.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/three-mouths-one-desire?printing=573a88e9-ac01-4402-8e3d-2420dc4ca949",
    "name": "Three Mouths, One Desire",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance, Doll",
    "cost": 2,
    "power": null,
    "ram": 3,
    "keywords": null,
    "rules_text": "Search the top 3 cards of your deck. Add 1 to your hand. You may add 1 more for each friendly min Gig. Bottom-deck the rest.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-137",
    "illustrated_by": "Łukasz Poller",
    "eddie": true,
    "image": "/images/WNTC-137.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/nocturne-op55-n1?printing=70c7f11e-e41d-44f2-b5cd-e8568915d6ac",
    "name": "Nocturne OP55 N1",
    "subname": null,
    "type": "Program",
    "subtype": "Arasaka, Plan",
    "cost": 3,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "If your fixer area is empty, play this Program for 1 €$. Choose one effect.\nDraw 2. // A Unit can't attack until your next turn. // A friendly Legend may use {Go Solo} for -2 €$ this turn, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-134",
    "illustrated_by": "Michał Dziekan",
    "eddie": true,
    "image": "/images/WNTC-134.png",
    "color": "Blue"
  },
  {
    "url": "https://cyberpunktcg.com/cards/detonate?printing=bec995b7-b76b-4605-9c36-3d7697cdd4f5",
    "name": "Detonate",
    "subname": null,
    "type": "Program",
    "subtype": "Quickhack",
    "cost": 1,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "{Quick} Defeat a rival Gear with power 2 or less.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-031",
    "illustrated_by": "Michal Ivan",
    "eddie": true,
    "image": "/images/WNTC-031.png",
    "color": "Red"
  },
  {
    "url": "https://cyberpunktcg.com/cards/maxtac-heavy?printing=060f0c56-cbb7-45fd-a0cd-9c7b9d0f8103",
    "name": "MaxTac Heavy",
    "subname": null,
    "type": "Unit",
    "subtype": "NCPD",
    "cost": 7,
    "power": 8,
    "ram": 3,
    "keywords": null,
    "rules_text": "Play this Unit for -1 €$ for each of a Rival’s Units, to a minimum of 1 €$.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-081",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": false,
    "image": "/images/WNTC-081.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/memory-relapse?printing=ef9f2959-de87-4a54-be45-5c9dcc507aba",
    "name": "Memory Relapse",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 4,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "Spend a rival Unit. It can't ready until your next turn. If your ☆ (Street Cred) is an even number, draw 1.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-100",
    "illustrated_by": "Max Fiumara",
    "eddie": true,
    "image": "/images/WNTC-100.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/tyger-s-whisper?printing=28267ce7-17dc-42c4-b8c4-4235a7f3c3df",
    "name": "Tyger's Whisper",
    "subname": null,
    "type": "Unit",
    "subtype": "Fixer, Tyger Claws",
    "cost": 2,
    "power": 0,
    "ram": 1,
    "keywords": null,
    "rules_text": "{Play} You may Call a Legend for free. (You can only Call a Legend once per turn.)\n(Units with power 0 don't steal Gigs.)",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-090",
    "illustrated_by": "Bernard Kowalczuk",
    "eddie": false,
    "image": "/images/WNTC-090.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/we-gotta-live-together?printing=63821536-cdf5-4347-812a-0bf72d727596",
    "name": "We Gotta Live Together",
    "subname": null,
    "type": "Program",
    "subtype": "Aldecado, Nomad",
    "cost": 5,
    "power": null,
    "ram": 2,
    "keywords": null,
    "rules_text": "If a Rival controls at least 2 more Gigs than you, play this Program for 3 €$.\nPlay up to 2 Units with cost 3 or less from your trash for free.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-104",
    "illustrated_by": "Olgierd Ciszak",
    "eddie": true,
    "image": "/images/WNTC-104.png",
    "color": "Green"
  },
  {
    "url": "https://cyberpunktcg.com/cards/towerfall?printing=15920617-a06f-4302-9dfb-c85d3470c7eb",
    "name": "Towerfall",
    "subname": null,
    "type": "Program",
    "subtype": "Braindance",
    "cost": 6,
    "power": null,
    "ram": 4,
    "keywords": null,
    "rules_text": "Choose one effect. If you have less ☆ (Street Cred) than a Rival, choose both instead.\nGive all rival Units -5 power this turn. // Bottom-deck all rival Units with power 0.",
    "set": "Welcome to Night City — Retail (WELCOMETONIGHTCITYRETAIL)",
    "number": "WNTC-138",
    "illustrated_by": "Mooncolony",
    "eddie": true,
    "image": "/images/WNTC-138.png",
    "color": "Blue"
  }
]
;
});
define("data/choice-types.json", function(module, exports, require){
module.exports={
  "choose_gig":                   { "zone": "gigs",         "response": "iid",           "ui": "modal",   "hint": "Click a gig." },
  "choose_unit":                  { "zone": "field",        "response": "iid",           "ui": "click",   "hint": "Click a unit." },
  "choose_legend":                { "zone": "legends",      "response": "iid",           "ui": "click",   "hint": "Click a legend." },
  "choose_gear":                  { "zone": "equipped",     "response": "iid",           "ui": "click",   "hint": "Click a gear." },
  "choose_card_in_hand":          { "zone": "hand",         "response": "iid",           "ui": "click",   "hint": "Click a card in hand." },
  "choose_card_in_trash":         { "zone": "trash",        "response": "iid",           "ui": "click",   "hint": "Click a card in trash." },
  "choose_card_in_hand_or_trash": { "zone": "hand_or_trash","response": "iid",           "ui": "click",   "hint": "Click a card in hand or trash." },
  "choose_card_in_deck":          { "zone": "deck",         "response": "iid",           "ui": "click",   "hint": "Click a card in deck." },
  "choose_in_play":               { "zone": "in_play",      "response": "iid",           "ui": "click",   "hint": "Click a unit or legend." },        
  "choose_amount":                { "zone": null,           "response": "amount",        "ui": "buttons", "hint": "Choose an amount." },
  "choose_card_type":             { "zone": null,           "response": "card_type",     "ui": "buttons", "hint": "Choose a card type." },
  "acknowledge_reveal":           { "zone": null,           "response": "acknowledge",   "ui": "modal",   "hint": "Revealed card." },
  "confirm_optional":             { "zone": null,           "response": "accept",        "ui": "confirm", "hint": "Optional effect." },
  "choose_from_top_n":            { "zone": null,           "response": "selected_iids", "ui": "modal",   "hint": "Choose cards." },
  "choose_units":                 { "zone": "field",        "response": "selected_iids", "ui": "click",   "hint": "Click units to toggle." }
}
;
});
define("index.js", function(module, exports, require){
'use strict';

const { step, defaultPassAction } = require('./lib/turn');
const { validateDeck, deckIsIllegal, setupGame } = require('./lib/setup');
const { evalExpr } = require('./lib/eval');
const { effectiveKeywords, goSoloCost, legendCallCost, applyStaticPower } = require('./lib/events');
const { legendSpendable } = require('./lib/primitives');
const { effectivePlayCost } = require('./lib/cost');
const { cleanBoardForExternal, disableTrace } = require('./lib/trace');

const { CARDS, CARD_SCRIPTS } = require('./lib/cards');
const CHOICE_TYPES = require('./data/choice-types.json');

module.exports = {
  step, setupGame, validateDeck, deckIsIllegal, evalExpr, effectiveKeywords,
  effectivePlayCost, goSoloCost, legendCallCost, applyStaticPower, legendSpendable,
  cleanBoardForExternal, disableTrace,
  defaultPassAction,
  CARDS, CARD_SCRIPTS, CHOICE_TYPES,
}; 

});

var api=load('index.js');
root.PunkEngine=api;
if(typeof module!=='undefined' && module.exports) module.exports=api;
})(typeof window!=='undefined'?window:globalThis);
