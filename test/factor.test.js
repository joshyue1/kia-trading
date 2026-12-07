const test = require('node:test');
const assert = require('node:assert/strict');
const fx = require('../public/factor.js');

// Deterministic PRNG so the synthetic markets are identical on every run.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const gauss = rand => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const HOUR = 36e5;

// 1h bars. When `plant` is set, the next bar's return follows this bar's taker-buy share.
function market(n, { seed = 7, plant = 0 } = {}) {
  const rand = rng(seed),
    rows = [];
  let price = 100,
    share = 0.5;
  for (let i = 0; i < n; i++) {
    const ret = plant * (share - 0.5) + 0.004 * gauss(rand),
      o = price,
      c = o * Math.exp(ret),
      q = 1e6 * (0.6 + rand());
    share = 0.5 + 0.08 * gauss(rand);
    rows.push({ t: i * HOUR, o, h: Math.max(o, c) * (1 + 0.002 * rand()), l: Math.min(o, c) * (1 - 0.002 * rand()), c, v: q / c, q, n: 500 + Math.floor(500 * rand()), tb: q * share });
    price = c;
  }
  return rows;
}
function derivFor(rows, seed = 3) {
  const rand = rng(seed),
    pts = f => rows.map(r => ({ t: r.t, v: f() }));
  let oi = 1000;
  return {
    period: '1h',
    oi: rows.map(r => ((oi *= 1 + 0.01 * gauss(rand)), { t: r.t, oi, oiv: oi * r.c })),
    lsAcct: pts(() => 1 + 0.2 * rand()),
    lsTop: pts(() => 1 + 0.3 * rand()),
    takerF: pts(() => 1 + 0.1 * gauss(rand)),
    basis: pts(() => 0.0005 * gauss(rand)),
    funding: rows.filter((_, i) => i % 8 === 0).map(r => ({ t: r.t, v: 0.0001 + 0.00005 * gauss(rand) })),
  };
}

test('rank correlation handles order and ties', () => {
  assert.deepEqual(fx.fxRanks([10, 30, 20, 20]), [0, 3, 1.5, 1.5]);
  assert.equal(fx.fxSpearman([1, 2, 3, 4], [1, 4, 9, 16]), 1);
  assert.equal(fx.fxSpearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
});

test('inverse normal matches known quantiles', () => {
  assert.ok(Math.abs(fx.fxInvNorm(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(fx.fxInvNorm(0.0001) + 3.719016) < 1e-5);
});

test('every candidate is pairwise: P singles + C(P,2) × (+, −, ×, ÷ both ways)', () => {
  const prims = fx.FX_PRIMS.slice(0, 6);
  assert.equal(fx.fxSpecs(prims).length, 6 + 15 * 5);
  assert.equal(fx.fxSpecs(prims, { add: true }).length, 6 + 15);
  const div = fx.fxSpecs(prims, { div: true }).filter(s => s.op === 'div');
  assert.ok(div.some(s => s.label === `${prims[0].label} ÷ ${prims[1].label}`));
  assert.ok(div.some(s => s.label === `${prims[1].label} ÷ ${prims[0].label}`));
});

test('primitives never look ahead', () => {
  const rows = market(400),
    deriv = derivFor(rows),
    cut = 300,
    full = fx.fxPrimitives(rows, deriv, '1h'),
    // rewrite everything after `cut`: values up to `cut` must not move
    altered = rows.map((r, i) => (i > cut ? { ...r, c: r.c * 1.3, h: r.h * 1.3, q: r.q * 3, tb: r.q * 2.9 } : r)),
    alteredDeriv = { ...deriv, oi: deriv.oi.map((p, i) => (i > cut ? { ...p, oi: p.oi * 2 } : p)) },
    other = fx.fxPrimitives(altered, alteredDeriv, '1h');
  full.forEach((p, k) => {
    for (let i = 0; i <= cut; i++) {
      const a = p.z[i],
        b = other[k].z[i];
      assert.ok((Number.isNaN(a) && Number.isNaN(b)) || Math.abs(a - b) < 1e-12, `${p.key} changed at ${i}`);
    }
  });
});

test('futures points only count one statistics period after their timestamp', () => {
  const rows = [0, 1, 2, 3].map(i => ({ t: i * HOUR })),
    aligned = fx.fxAlign(rows, [{ t: HOUR, v: 5 }], HOUR, HOUR, 2 * HOUR);
  // stamped at bar 1's open (= bar 0's close) but covering bar 1, so it is first usable at bar 1's close
  assert.ok(Number.isNaN(aligned[0]));
  assert.equal(aligned[1], 5);
  assert.equal(aligned[2], 5);
});

test('a planted taker-flow edge is found and survives out of sample', () => {
  const rows = market(1500, { plant: 0.06 }),
    r = fx.fxAnalyze(rows, derivFor(rows), '1h', { horizon: 1, scope: 'kline' });
  assert.equal(r.top[0].label, '主动买占比');
  assert.equal(r.top[0].dir, 1);
  assert.equal(r.top[0].verdict[1], 'good');
  assert.ok(r.top[0].oosIC > 0.2);
  assert.ok(r.composite && r.composite.oosIC > 0.2);
});

test('pure noise rarely clears the multiple-testing line', () => {
  const rows = market(1500, { seed: 11 }),
    r = fx.fxAnalyze(rows, derivFor(rows), '1h', { horizon: 3, scope: 'all' });
  assert.equal(r.scope, 'all');
  assert.ok(r.candidates > 500);
  assert.ok(r.counts.aboveNoise / r.candidates < 0.05, `${r.counts.aboveNoise} of ${r.candidates} above noise`);
});

test('falls back to kline factors when futures history is missing', () => {
  const rows = market(800),
    r = fx.fxAnalyze(rows, { period: '1h', oi: [], lsAcct: [], lsTop: [], takerF: [], basis: [], funding: [] }, '1h', {});
  assert.equal(r.scope, 'kline');
  assert.ok(r.fallback);
  assert.ok(r.prims.every(p => p.group === 'kline'));
});

// Minimal stand-in for an fxAnalyze result with a given composite.
const withComposite = (c, extra = {}) => ({
  scope: 'all',
  noise: 0.2,
  composite: c && { verdict: ['稳健', 'good'], oosIC: 0.2, oosT: 2.5, signal: 0.6, members: ['a', 'b'], ...c },
  ...extra,
});

test('decision stays neutral when no frame has a validated composite', () => {
  const d = fx.fxDecision([
    { frame: '15m', result: withComposite(null) },
    { frame: '1h', result: withComposite({ verdict: ['样本外失效', 'bad'] }) },
    { frame: '4h', error: '可用样本 120 根' },
  ]);
  assert.equal(d.key, 'neutral');
  assert.equal(d.score, null);
  assert.deepEqual(d.frames.map(f => f.status), ['无显著因子', '样本外失效', '数据不足']);
});

test('decision ignores frames whose out-of-sample edge is not significant', () => {
  const d = fx.fxDecision([
    { frame: '15m', result: withComposite({ signal: -0.9, oosT: fx.FX_DECISION_MIN_T - 0.1 }) },
    { frame: '1h', result: withComposite({ signal: 0.6, oosIC: 0.3 }) },
    { frame: '4h', result: withComposite({ signal: 0.3, oosIC: 0.1 }) },
  ]);
  assert.equal(d.frames[0].status, '样本外不显著');
  assert.equal(d.key, 'bull');
  assert.equal(d.label, '做多');
  assert.ok(Math.abs(d.score - (0.3 * 0.6 + 0.1 * 0.3) / 0.4) < 1e-12);
});

test('valid frames pointing opposite ways give no direction', () => {
  const d = fx.fxDecision([
    { frame: '15m', result: withComposite({ signal: 0.7 }) },
    { frame: '1h', result: withComposite({ signal: -0.5 }) },
  ]);
  assert.equal(d.key, 'neutral');
  assert.equal(d.label, '分歧 · 观望');
});

test('a planted edge produces a directional decision', () => {
  const rows = market(1500, { plant: 0.06 }),
    result = fx.fxAnalyze(rows, derivFor(rows), '1h', { horizon: 1, scope: 'kline' }),
    d = fx.fxDecision([{ frame: '1h', result }]);
  assert.equal(d.frames[0].valid, true);
  // with one valid frame the decision score is exactly that frame's live composite reading
  assert.equal(d.score, result.composite.signal);
});
