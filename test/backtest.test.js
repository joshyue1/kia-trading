const test = require('node:test');
const assert = require('node:assert/strict');

// backtest.js is a browser script; give it the two globals it borrows from app.js.
global.periodsPerYear = f => 525600 / { '1m': 1, '15m': 15, '1h': 60, '1d': 1440 }[f];
global.ema = (values, n) => {
  const out = [], k = 2 / (n + 1);
  values.forEach((v, i) => out.push(i ? v * k + out[i - 1] * (1 - k) : v));
  return out;
};
const bt = require('../public/backtest.js');

const HOUR = 36e5;
// Deterministic synthetic candles: a slow uptrend with a sine wiggle so bands get broken now and then.
function candles(n, { drift = 0.002, start = 100 } = {}) {
  const rows = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    const o = price;
    price = price * (1 + drift) + Math.sin(i / 6) * price * 0.01;
    const c = price, h = Math.max(o, c) * 1.004, l = Math.min(o, c) * 0.996, v = 100 + (i % 7) * 20, q = v * c;
    rows.push({ t: i * HOUR, o, h, l, c, v, q, tb: q * 0.55 });
  }
  return rows;
}
const PARAMS = { bbPeriod: 20, bbStd: 2, volExpansion: 1.05, trailAtr: 2.6, levCap: 1.8 };

test('aggregate45 aligns to 45-minute boundaries and merges three 15m bars', () => {
  const m15 = 9e5, rows = [];
  for (let i = 0; i < 10; i++) rows.push({ t: 27e5 * 10 + m15 * (i - 1), o: i, h: i + 1, l: i - 1, c: i + 0.5, v: 1, q: 2, n: 4, tb: 1 });
  const out = bt.aggregate45(rows);
  assert.equal(out[0].t % 27e5, 0);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { t: rows[1].t, o: 1, h: 4, l: 0, c: 3.5, v: 3, q: 6, n: 12, tb: 3 });
});

test('zScore needs 10 samples and is 0 for a flat series', () => {
  assert.equal(bt.zScore([1, 2, 3], 2, 50), null);
  assert.equal(bt.zScore(Array(20).fill(5), 19, 50), 0);
  const rising = Array.from({ length: 20 }, (_, i) => i);
  assert.ok(bt.zScore(rising, 19, 20) > 1.5);
});

test('signals fill at the next bar open, never at the signal bar', () => {
  const rows = candles(600), series = bt.quantSeries(rows, PARAMS, [], '1h');
  const r = bt.simulateStrategy(rows, series, false, PARAMS, '1h');
  assert.ok(r.trades > 0, 'synthetic data should trade');
  for (const trade of r.tradeLog) {
    assert.equal(r.signals[trade.entry - 1], 'BUY', 'entry bar follows a BUY signal');
    assert.ok(trade.exit > trade.entry);
  }
});

test('slippage and fees can only lower returns', () => {
  const rows = candles(600), series = bt.quantSeries(rows, PARAMS, [], '1h');
  const free = bt.simulateStrategy(rows, series, false, PARAMS, '1h', { slippage: 0 });
  const costly = bt.simulateStrategy(rows, series, false, PARAMS, '1h', { slippage: 0.002 });
  assert.equal(free.trades, costly.trades);
  assert.ok(costly.returnPct < free.returnPct);
});

test('window options keep trading inside [from, to)', () => {
  const rows = candles(800), series = bt.quantSeries(rows, PARAMS, [], '1h');
  const r = bt.simulateStrategy(rows, series, false, PARAMS, '1h', { from: 500, to: 700 });
  for (const trade of r.tradeLog) {
    assert.ok(trade.entry >= 500 && trade.exit < 700, JSON.stringify(trade));
  }
  r.signals.forEach((s, i) => s && assert.ok(i >= 500 && i < 700));
});

test('buy-and-hold matches the price change minus costs', () => {
  const rows = candles(300, { drift: 0.001 });
  const hold = bt.buyAndHold(rows, 200, 300, 0);
  const expected = ((rows[299].c / rows[200].o) * (1 - 0.0005) ** 2 - 1) * 100;
  assert.ok(Math.abs(hold.returnPct - expected) < 1e-9);
});

test('leverage gate is ignored on 1m because OI is only 5-minute granular', () => {
  const rows = candles(600), oi = rows.map((r, i) => ({ t: r.t, oi: 1000 + i * 50, z: 9 })); // always "overheated"
  const strict = { ...PARAMS, volExpansion: 0 };
  const hourly = bt.simulateStrategy(rows, bt.quantSeries(rows, strict, oi, '1h'), true, strict, '1h');
  assert.equal(hourly.trades, 0);
  assert.ok(hourly.reasons.lev > 0);
  assert.equal(bt.simulateStrategy(rows, bt.quantSeries(rows, strict, oi, '1m'), true, strict, '1m').reasons.lev, 0);
});

test('gridFor scans in-sample only and reports an out-of-sample replay', () => {
  const rows = candles(1000), result = bt.gridFor(rows, [], '1h', 'BTCUSDT', PARAMS);
  assert.equal(result.grid.length, bt.HEAT_BB.length);
  assert.equal(result.grid[0].length, bt.HEAT_VOL.length);
  assert.equal(result.inBars + result.outBars + 200, rows.length);
  assert.ok(result.currentOos.from >= 200 + result.inBars);
  assert.ok(bt.HEAT_BB.includes(result.best.bbPeriod));
  const rb = bt.robustness(result, PARAMS);
  assert.ok(rb.posShare >= 0 && rb.posShare <= 1);
  assert.equal(typeof rb.verdict[0], 'string');
});

test('slippage tiers: majors are cheapest, unknown symbols get the thin-book rate', () => {
  assert.ok(bt.slippageFor('BTCUSDT') < bt.slippageFor('SOLUSDT'));
  assert.ok(bt.slippageFor('SOLUSDT') < bt.slippageFor('HYPEUSDT'));
  assert.equal(bt.slippageFor('NEWUSDT'), bt.slippageFor('WLDUSDT'));
});
