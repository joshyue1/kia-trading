const test = require('node:test');
const assert = require('node:assert/strict');
const { bt } = require('../bot/lib');
const engine = require('../bot/engine');

const HOUR = 36e5;
const SYM = 'BTCUSDT';
function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
function market(n, seed = 1) {
  const rand = rng(seed),
    rows = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p *= 1 + (rand() - 0.49) * 0.03;
    const c = p,
      q = 1e6 * (0.5 + rand());
    rows.push({ t: i * HOUR, o, h: Math.max(o, c) * (1 + rand() * 0.01), l: Math.min(o, c) * (1 - rand() * 0.01), c, v: q / c, q, tb: q * (0.3 + rand() * 0.4) });
  }
  const oi = rows.map((r, i) => ({ t: r.t, oi: 1000 + 100 * Math.sin(i / 20) + 50 * rand() }));
  oi.forEach((x, i, a) => (x.z = bt.zScore(a.map(y => y.oi), i, 50)));
  return { rows, oi };
}
const NO_GUARDS = { maxGross: 99, minNotionalShare: 0, maxDailyLoss: 1, maxDrawdown: 1, requireTrend4h: false };

test('replaying history with full sizing reproduces the backtest trade for trade', () => {
  let compared = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { rows, oi } = market(1500, seed),
      params = { ...engine.DEFAULT_PARAMS, bbPeriod: 14 + seed, volExpansion: 0.8 + (seed % 5) * 0.1 },
      series = bt.quantSeries(rows, params, oi, '1h'),
      slip = bt.slippageFor(SYM),
      ref = bt.simulateStrategy(rows, series, true, params, '1h', { slippage: slip }),
      state = engine.createState({ symbols: [SYM], params, risk: NO_GUARDS, sizing: 'full', now: 0 });
    // the backtest starts deciding at bar 200; the bot decides on bar i and fills at bar i+1's open
    for (let i = 200; i <= rows.length - 2; i++)
      engine.step(state, { [SYM]: { rows: rows.slice(0, i + 1), series, price: rows[i + 1].o, funding: [] } }, rows[i + 1].t);
    const bot = state.trades.slice().reverse(),
      // the backtest force-closes an open position on its last bar; the bot simply keeps holding
      done = ref.tradeLog.filter(t => t.exit < rows.length - 1);
    assert.equal(bot.length, done.length, `seed ${seed}`);
    bot.forEach((t, k) => {
      assert.equal(t.entryBar / HOUR + 1, done[k].entry);
      assert.equal(t.exitBar / HOUR + 1, done[k].exit);
      // the futures-style account pays the entry fee from margin, which differs from the backtest by fee² ≈ 2.5e-7
      assert.ok(Math.abs(t.ret - done[k].ret) < 1e-4, `seed ${seed} trade ${k}: ${t.ret} vs ${done[k].ret}`);
    });
    compared += bot.length;
  }
  assert.ok(compared > 50, `only ${compared} trades compared`);
});

// A hand-built bar that passes every entry gate.
function breakoutSetup() {
  const rows = [{ t: 0, o: 99, h: 106, l: 98, c: 105, v: 10, q: 1050, tb: 700 }],
    series = {
      ema50: [100],
      ema200: [95],
      upper: [104],
      lower: [90],
      atr: [1],
      avgAtr: [0.8],
      width: [0.1],
      avgWidth: [0.08],
      avgVolume: [8],
      flow: [350],
      levZ: [0.5],
    };
  return { rows, series };
}
const UP = { up: true, detail: '多头排列' };
const bull = { key: 'bull', label: '做多', score: 0.6 },
  flat = { key: 'neutral', label: '观望', score: null },
  bear = { key: 'bear', label: '做空', score: -0.6 };
function fresh(symbols = [SYM]) {
  return engine.createState({ symbols, now: 0 });
}

test('entries need the 4h trend; a bullish factor decision raises risk and leverage; every entry records its reasons', () => {
  const { rows, series } = breakoutSetup(),
    stopPct = (2.6 * 1) / 105,
    run = (veto, trend4h) => {
      const state = fresh();
      state.symbols[SYM].veto = veto;
      engine.step(state, { [SYM]: { rows, series, price: 105, funding: [], trend4h } }, HOUR);
      return state;
    };
  const blocked = run(flat, { up: false, detail: '非多头排列' });
  assert.equal(Object.keys(blocked.positions).length, 0);
  assert.match(blocked.symbols[SYM].signal.detail, /4h 非多头/);
  const leverage = [
    [flat, 0.005, 1.0],
    [bull, 0.0075, 1.5],
  ].map(([veto, risk, cap]) => {
    const p = run(veto, { up: true, detail: '多头排列' }).positions[SYM];
    assert.ok(p, 'position opened');
    assert.ok(Math.abs(p.notional - Math.min((10000 * risk) / stopPct, 10000 * cap)) < 1e-6);
    assert.ok(p.why.length >= 8 && p.why.some(line => line.includes('突破布林上轨')));
    return p.leverage;
  });
  assert.ok(leverage[0] < leverage[1]);
});

test('a bearish factor decision, a pause or the daily breaker block entries', () => {
  const { rows, series } = breakoutSetup(),
    cases = [
      [s => (s.symbols[SYM].veto = bear), '因子看空'],
      [s => ((s.symbols[SYM].veto = flat), (s.paused = true)), '已暂停'],
      [s => ((s.symbols[SYM].veto = flat), (s.breaker = { date: '1970-01-01' })), '日内熔断'],
      [() => {}, '因子未就绪'],
    ];
  for (const [setup, label] of cases) {
    const state = fresh();
    setup(state);
    engine.step(state, { [SYM]: { rows, series, price: 105, funding: [], trend4h: UP } }, HOUR);
    assert.equal(Object.keys(state.positions).length, 0);
    assert.match(state.symbols[SYM].signal.detail, new RegExp(label));
  }
});

test('total exposure is capped across symbols', () => {
  const { rows, series } = breakoutSetup(),
    symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'TRXUSDT', 'SUIUSDT', 'NEARUSDT'], // ≈0.3x each
    state = fresh(symbols),
    m = {};
  for (const s of symbols) {
    state.symbols[s].veto = bull;
    m[s] = { rows, series, price: 105, funding: [], trend4h: { up: true, detail: '多头排列' } };
  }
  engine.step(state, m, HOUR);
  const gross = engine.grossExposure(state) / engine.portfolioEquity(state);
  assert.ok(gross <= state.risk.maxGross + 1e-9, `gross ${gross}`);
  assert.ok(Object.keys(state.positions).length < symbols.length);
  assert.ok(Object.values(state.symbols).some(s => /总仓位已满/.test(s.signal.detail)));
});

test('funding is charged only for timestamps the position was held over, and only once', () => {
  const { rows, series } = breakoutSetup(),
    state = fresh();
  state.symbols[SYM].veto = flat;
  engine.step(state, { [SYM]: { rows, series, price: 105, funding: [{ t: HOUR - 1, rate: 0.01, mark: 105 }], trend4h: UP } }, HOUR);
  const p = state.positions[SYM];
  assert.equal(p.funding, 0, 'funding before the entry is not charged');
  const next = { rows: [...rows, { ...rows[0], t: HOUR, c: 106, l: 104 }], series: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, [...v, v[0]]])) },
    funding = [{ t: 2 * HOUR, rate: 0.0001, mark: 106 }];
  engine.step(state, { [SYM]: { ...next, price: 106, funding } }, 2 * HOUR + 1000);
  engine.step(state, { [SYM]: { ...next, price: 106, funding } }, 2 * HOUR + 2000);
  assert.ok(Math.abs(p.funding - p.qty * 106 * 0.0001) < 1e-12);
});

test('a bar that closed too long ago is recorded but not traded', () => {
  const { rows, series } = breakoutSetup(),
    state = fresh();
  state.symbols[SYM].veto = flat;
  engine.step(state, { [SYM]: { rows, series, price: 105, funding: [], actionable: false, trend4h: UP } }, HOUR);
  assert.equal(Object.keys(state.positions).length, 0);
  assert.equal(state.symbols[SYM].signal.type, 'STALE');
});

test('daily breaker trips on the loss limit and the report groups by UTC day', () => {
  const { rows, series } = breakoutSetup(),
    state = fresh();
  state.symbols[SYM].veto = flat;
  engine.step(state, { [SYM]: { rows, series, price: 105, funding: [], trend4h: UP } }, HOUR);
  const p = state.positions[SYM],
    crash = 105 - (0.04 * 10000) / p.qty; // a 4% account loss
  engine.step(state, { [SYM]: { price: crash } }, 2 * HOUR);
  assert.ok(state.breaker);
  engine.flattenAll(state, { [SYM]: crash }, 3 * HOUR);
  const days = engine.dailyReport(state);
  assert.equal(days.length, 1);
  assert.equal(days[0].entries, 1);
  assert.equal(days[0].exits, 1);
  // the day's PnL runs to the last hourly equity point
  assert.ok(Math.abs(days[0].pnl - (state.equity.at(-1).eq - 10000)) < 1e-9);
  assert.equal(state.trades[0].reason, 'manual');
});
