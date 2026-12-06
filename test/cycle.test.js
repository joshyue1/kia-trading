const test = require('node:test');
const assert = require('node:assert/strict');
const cy = require('../public/cycle.js');

test('score anchors: historical bottoms score low, historical tops score high', () => {
  assert.equal(cy.mvrvScore(1.0), 20);
  assert.equal(cy.mvrvScore(0.3), 0);
  assert.equal(cy.mvrvScore(9), 100);
  assert.equal(cy.cvddScore(3.7), 15);
  assert.ok(cy.valuationScore(0.75, 3.38) < 15, '2022 bottom reads as deep value');
  assert.ok(cy.valuationScore(0.69, 3.17) < 15, '2018 bottom reads as deep value');
  assert.ok(cy.valuationScore(2.85, 18.1) >= 85, '2021 top reads as bubble');
  assert.ok(cy.valuationScore(4.43, 35.4) >= 85, '2017 top reads as bubble');
  assert.ok(cy.valuationScore(2.29, 10.67) >= 65, '2025 top at least overvalued');
});

test('valuation falls back to MVRV alone when CVDD is missing', () => {
  assert.equal(cy.valuationScore(1.5, null), 40);
});

test('zones cover 0-100 without gaps', () => {
  for (let s = 0; s <= 100; s += 0.5) assert.ok(cy.cycleZone(s));
  assert.equal(cy.cycleZone(10).key, 'deep-value');
  assert.equal(cy.cycleZone(50).key, 'fair');
  assert.equal(cy.cycleZone(99).key, 'bubble');
});

// Synthetic boom-bust: up 10x, down 80%, up 5x (open cycle).
function boomBust() {
  const price = [];
  const leg = (from, to, days) => {
    for (let i = 0; i < days; i++) price.push(from * (to / from) ** (i / days));
  };
  leg(100, 1000, 400);
  leg(1000, 200, 300);
  leg(200, 1000, 300);
  return price;
}

test('pivots: confirmed top before a 75% fall, bottom before a 3x rally, open top afterwards', () => {
  const price = boomBust();
  const { pivots, pending } = cy.findCyclePivots(price);
  assert.equal(pivots.length, 2);
  assert.equal(pivots[0].type, 'top');
  assert.equal(pivots[0].i, 400);
  assert.equal(pivots[1].type, 'bottom');
  assert.equal(pivots[1].i, 700);
  assert.equal(pending.type, 'top');
  assert.equal(pending.confirmed, false);
});

test('a 60% fall is not a cycle top', () => {
  const price = [];
  for (let i = 0; i < 200; i++) price.push(100 + i);
  for (let i = 0; i < 200; i++) price.push(299 * (1 - 0.6 * (i / 199)));
  assert.equal(cy.findCyclePivots(price).pivots.length, 0);
});

function dataFor(price, mvrv = 1.5, cvddRatio = 5) {
  return { start: 15000, price, mvrv: price.map(() => mvrv), cvdd: price.map(p => p / cvddRatio) };
}

test('series: realised price, CVDD ratio and volatility', () => {
  // Alternating +/-1% days: daily log-return sd ~1%, annualised ~19%.
  const price = [100];
  for (let i = 1; i < 400; i++) price.push(price[i - 1] * (i % 2 ? 1.01 : 1 / 1.01));
  const s = cy.buildCycleSeries(dataFor(price, 2, 4));
  assert.equal(s.n, 400);
  assert.ok(Math.abs(s.realized[10] - price[10] / 2) < 1e-9);
  assert.ok(Math.abs(s.ratio[10] - 4) < 1e-9);
  assert.equal(s.vol[10], null);
  assert.ok(Math.abs(s.vol[100] - Math.log(1.01) * Math.sqrt(365) * 100) < 0.5, String(s.vol[100]));
  assert.equal(s.t[1] - s.t[0], 86400000);
});

test('cycle table pairs tops with the bottom that followed and measures the drawdown', () => {
  const price = boomBust(),
    s = cy.buildCycleSeries(dataFor(price)),
    { pivots, pending } = cy.findCyclePivots(price),
    rows = cy.cycleTable(s, pivots, pending);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].bottom, 700);
  assert.ok(Math.abs(rows[0].drawdown + 80) < 0.5);
  assert.equal(rows[1].confirmed, false);
  assert.equal(rows[1].bottom, null);
});

test('assessment uses the live price against the latest realised price and CVDD', () => {
  const price = boomBust(),
    s = cy.buildCycleSeries(dataFor(price, 2, 5)),
    last = price.at(-1);
  const a = cy.assessCycle(s, last / 2); // live price is half the last close
  assert.ok(a.live);
  assert.ok(Math.abs(a.mvrv - 1) < 1e-9);
  assert.ok(Math.abs(a.ratio - 2.5) < 1e-9);
  assert.equal(a.zone.key, 'deep-value');
  const realized = a.levels.find(l => l.label.startsWith('实现价格'));
  assert.ok(Math.abs(realized.distance) < 1e-9);
  assert.ok(a.levels.every((l, i) => !i || a.levels[i - 1].price >= l.price), 'levels sorted high to low');
  assert.equal(cy.assessCycle(s, NaN).live, false);
});
