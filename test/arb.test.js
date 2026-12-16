const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../arb/engine');

const HOUR = 36e5;
const NOW = 1000 * HOUR;
// hourly funding history ending just before `end`
const history = (rate, end = NOW, hours = 720) => Array.from({ length: hours }, (_, k) => ({ t: end - (hours - k) * HOUR + 1, rate }));
// one symbol's snapshot: Entropy book around `mid`, Arcus all-in buy/sell `gap` bp away with `half` bp half-spread
function quote({ mid = 100, half = 5, gap = 0, eHalf = 1, rate = 0.00002, hist = history(0.00002), oracle } = {}) {
  const a = mid * (1 + gap / 1e4);
  return {
    entropy: { bid: mid - eHalf / 100, ask: mid + eHalf / 100, mid, oracle: oracle ?? mid, funding: rate },
    arcus: { buy: a * (1 + half / 1e4), sell: a * (1 - half / 1e4), ref: mid, feeBps: 5 },
    funding: hist,
  };
}

test('quotes that are far apart or one-sided are never traded', () => {
  const r = engine.RULES,
    stats = engine.fundingStats(history(0.00002), NOW);
  assert.match(engine.evaluate(r, quote({ gap: 700 * 100 }), stats).reason, /偏离/);
  assert.match(engine.evaluate(r, { ...quote(), entropy: { bid: null, ask: null } }, stats).reason, /盘口为空/);
  assert.match(engine.evaluate(r, { ...quote(), arcus: null }, stats).reason, /Arcus/);
  const ok = engine.evaluate(r, quote(), stats);
  assert.ok(ok.ok);
  // cost = Arcus spread 10 bp + Entropy spread 2 bp + 2 × 1 bp fee
  assert.ok(Math.abs(ok.roundTrip - 0.0014) < 1e-6, ok.roundTrip);
  assert.ok(Math.abs(ok.carry - 0.00002 * 168) < 1e-12);
});

test('opens a carry pair when a week of funding beats the round trip, with reasons and correct cash', () => {
  const state = engine.createState({ now: 0 }),
    events = engine.step(state, { NVDA: quote() }, NOW),
    p = state.positions.NVDA;
  assert.ok(p, 'pair opened');
  assert.equal(p.kind, 'carry');
  assert.equal(events[0].type, 'OPEN');
  assert.ok(p.why.length >= 5 && p.why[0].includes('资金费套利'));
  assert.ok(Math.abs(p.qty * p.spotPx - 2000) < 1e-9);
  assert.ok(Math.abs(p.margin - (p.qty * p.perpPx) / 3) < 1e-9);
  // marked at what closing would fetch right now: equity drops by about the round-trip cost (14 bp of $2,000)
  const eq = engine.portfolioEquity(state);
  assert.ok(eq < 10000 && eq > 10000 - 2000 * 0.0016, eq);
});

test('no pair when funding is too small or turned negative recently', () => {
  for (const [hist, rate, label] of [
    [history(0.000002), 0.000002, /不够覆盖/],
    [history(0.00002).map((f, i, a) => (i > a.length - 12 ? { ...f, rate: -0.0002 } : f)), -0.0001, /不稳定/],
  ]) {
    const state = engine.createState({ now: 0 });
    engine.step(state, { NVDA: quote({ hist, rate }) }, NOW);
    assert.equal(Object.keys(state.positions).length, 0);
    assert.match(state.symbols.NVDA.signal.detail, label);
  }
});

test('the hedge cancels price moves, and the short collects funding once per settlement', () => {
  const state = engine.createState({ now: 0 });
  engine.step(state, { NVDA: quote() }, NOW);
  const p = state.positions.NVDA,
    before = engine.portfolioEquity(state);
  // both venues +10%; two hourly settlements at 0.002% each
  const later = [...history(0.00002), { t: NOW + HOUR, rate: 0.00002 }, { t: NOW + 2 * HOUR, rate: 0.00002 }];
  engine.step(state, { NVDA: quote({ mid: 110, hist: later }) }, NOW + 2 * HOUR + 5000);
  engine.step(state, { NVDA: quote({ mid: 110, hist: later }) }, NOW + 2 * HOUR + 65000);
  const funding = 2 * 0.00002 * p.qty * 110;
  assert.ok(Math.abs(p.funding - funding) < 1e-9, `${p.funding} vs ${funding}`);
  const after = engine.portfolioEquity(state);
  // equity moved by the funding, not by the 10% move (a $220 swing per leg). The only residue is the Arcus
  // 5 bp exit half-spread and the 1 bp Entropy exit fee applied to a 10% higher price: 20 shares × $10 × 0.0006 = $0.12
  assert.ok(Math.abs(after - before - funding + 0.12) < 0.005, `${before} → ${after}`);
});

test('a carry pair closes when 24h funding turns negative, and the trade adds up', () => {
  const state = engine.createState({ now: 0 });
  engine.step(state, { NVDA: quote() }, NOW);
  const neg = [...history(0.00002), ...Array.from({ length: 30 }, (_, k) => ({ t: NOW + (k + 1) * HOUR, rate: -0.0001 }))];
  engine.step(state, { NVDA: quote({ hist: neg, rate: -0.0001 }) }, NOW + 31 * HOUR);
  assert.equal(Object.keys(state.positions).length, 0);
  const t = state.trades[0];
  assert.equal(t.reason, 'funding');
  assert.ok(t.funding < 0);
  assert.ok(Math.abs(t.pnl - (t.priceLeg + t.funding - t.fees)) < 1e-6, `${t.pnl} vs ${t.priceLeg + t.funding - t.fees}`);
  assert.ok(Math.abs(engine.portfolioEquity(state) - (10000 + t.pnl)) < 1e-6);
});

test('a squeeze tops up the short margin from the reserve', () => {
  const state = engine.createState({ now: 0 });
  engine.step(state, { NVDA: quote() }, NOW);
  const p = state.positions.NVDA,
    margin = p.margin;
  engine.step(state, { NVDA: quote({ mid: 120 }) }, NOW + 60000); // +20%: the short loses 60% of its margin
  assert.ok(p.margin > margin && p.topUps > 0);
  assert.equal(state.events[0].type, 'MARGIN');
});

test('a price gap opens a spread pair that closes with a profit when the gap closes', () => {
  const state = engine.createState({ now: 0 });
  engine.step(state, { META: quote({ gap: -60, hist: history(0), rate: 0 }) }, NOW); // Arcus 60 bp cheaper than Entropy
  const p = state.positions.META;
  assert.ok(p && p.kind === 'spread');
  engine.step(state, { META: quote({ gap: 30, hist: history(0), rate: 0 }) }, NOW + 60000);
  const t = state.trades[0];
  assert.equal(t.reason, 'target');
  assert.ok(t.pnl > 0 && t.priceLeg > 0);
});

test('at most three pairs, best edge first, and one margin kept in reserve', () => {
  const state = engine.createState({ now: 0 }),
    snap = {};
  ['A', 'B', 'C', 'D', 'E'].forEach((s, k) => (snap[s] = quote({ hist: history(0.00002 + k * 0.00001), rate: 0.00003 })));
  engine.step(state, snap, NOW);
  assert.deepEqual(Object.keys(state.positions).sort(), ['C', 'D', 'E']);
  assert.ok(state.cash >= 2000 / 3);
  assert.equal(state.symbols.A.signal.type, 'BLOCK');
  const days = engine.dailyReport(state);
  assert.equal(days[0].opened, 3);
});
