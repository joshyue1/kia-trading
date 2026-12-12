const test = require('node:test');
const assert = require('node:assert/strict');
const { bt } = require('../bot/lib');
const engine = require('../bot/engine');

const HOUR = 36e5;
const SYM = 'BTCUSDT';
const TREND = engine.BOOKS.find(b => b.key === 'trend');
const SCALP = engine.BOOKS.find(b => b.key === 'scalp');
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
const NO_GUARDS = { maxGross: 99, minNotionalShare: 0, maxDailyLoss: 1, maxDrawdown: 1, requireTrend: false };

test('replaying history with full sizing reproduces the backtest trade for trade', () => {
  let compared = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const { rows, oi } = market(1500, seed),
      params = { ...engine.DEFAULT_PARAMS, bbPeriod: 14 + seed, volExpansion: 0.8 + (seed % 5) * 0.1 },
      series = bt.quantSeries(rows, params, oi, '1h'),
      ref = bt.simulateStrategy(rows, series, true, params, '1h', { slippage: bt.slippageFor(SYM) }),
      state = engine.createState({ symbols: [SYM], params, risk: NO_GUARDS, books: [TREND], sizing: 'full', now: 0 });
    // the backtest starts deciding at bar 200; the bot decides on bar i and fills at bar i+1's open
    for (let i = 200; i <= rows.length - 2; i++)
      engine.step(state, { [SYM]: { bars: { '1h': { rows, series, i } }, price: rows[i + 1].o, funding: [] } }, rows[i + 1].t);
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

test('a bar is never both a long breakout and a short breakdown', () => {
  const { rows, oi } = market(800, 5),
    series = bt.quantSeries(rows, engine.DEFAULT_PARAMS, oi, '1h');
  let longs = 0,
    shorts = 0;
  for (let i = 250; i < rows.length; i++) {
    const long = bt.strategyEntry(rows[i], series, i, engine.DEFAULT_PARAMS, true, true, 1).signal,
      short = bt.strategyEntry(rows[i], series, i, engine.DEFAULT_PARAMS, true, true, -1).signal;
    assert.ok(!(long && short));
    longs += long;
    shorts += short;
  }
  assert.ok(longs > 5 && shorts > 5);
});

// Hand-built bars that pass every gate: a long breakout, or (mirrored) a short breakdown.
function setup(side = 1) {
  const long = { t: 0, o: 99, h: 106, l: 98, c: 105, v: 10, q: 1050, tb: 700 },
    short = { t: 0, o: 101, h: 102, l: 94, c: 95, v: 10, q: 1050, tb: 350 },
    series = {
      ema50: [100],
      ema200: [side > 0 ? 95 : 105],
      upper: [104],
      lower: [96],
      atr: [1],
      avgAtr: [0.8],
      width: [0.1],
      avgWidth: [0.08],
      avgVolume: [8],
      flow: [side > 0 ? 350 : -350],
      levZ: [0.5],
    };
  return { rows: [side > 0 ? long : short], series };
}
const UP = { up: true, down: false, detail: '多头排列' },
  DOWN = { up: false, down: true, detail: '空头排列' };
const bull = { key: 'bull', label: '做多', score: 0.6 },
  flat = { key: 'neutral', label: '观望', score: null },
  bear = { key: 'bear', label: '做空', score: -0.6 };
function fresh(symbols = [SYM], books = [TREND]) {
  const state = engine.createState({ symbols, books, now: 0 });
  for (const s of symbols) state.symbols[s].veto = flat;
  return state;
}
const bars = (frame, x) => ({ [frame]: x });

test('short rules mirror the long rules on mirrored bars', () => {
  const { rows: [long], series: ls } = setup(1),
    { rows: [short], series: ss } = setup(-1),
    P = engine.DEFAULT_PARAMS;
  assert.deepEqual(bt.strategyEntry(long, ls, 0, P, true, true, 1), { signal: true, failed: [] });
  assert.deepEqual(bt.strategyEntry(short, ss, 0, P, true, true, -1), { signal: true, failed: [] });
  assert.equal(bt.strategyEntry(short, ss, 0, P, true, true, 1).signal, false);
  // exits: a close back above EMA50 ends a short; holding otherwise
  assert.equal(bt.strategyExit({ ...short, c: 101, h: 101 }, ss, 0, P, true, true, 94, -1), 'ema50');
  assert.equal(bt.strategyExit({ ...short, c: 97.5, h: 98 }, ss, 0, P, true, true, 94, -1), 'trail'); // 94 + 2.6 < 97.5
  assert.equal(bt.strategyExit({ ...short, c: 96, h: 96 }, ss, 0, P, true, true, 94, -1), null);
});

test('trend book: needs the 4h trend; a bullish factor raises risk and leverage; entries record their reasons', () => {
  const { rows, series } = setup(),
    stopPct = (2.6 * 1) / 105,
    run = (veto, trend4h) => {
      const state = fresh();
      state.symbols[SYM].veto = veto;
      engine.step(state, { [SYM]: { bars: bars('1h', { rows, series }), price: 105, funding: [], trend: { '4h': trend4h } } }, HOUR);
      return state;
    };
  const blocked = run(flat, DOWN);
  assert.equal(Object.keys(blocked.positions).length, 0);
  assert.match(blocked.symbols[SYM].books.trend.signal.detail, /4h 非多头/);
  const leverage = [
    [flat, 0.005, 1.0],
    [bull, 0.0075, 1.5],
  ].map(([veto, risk, cap]) => {
    const p = run(veto, UP).positions[`trend|${SYM}`];
    assert.ok(p, 'position opened');
    assert.ok(Math.abs(p.notional - Math.min((10000 * risk) / stopPct, 10000 * cap)) < 1e-6);
    assert.ok(p.why.length >= 8 && p.why.some(line => line.includes('突破布林上轨')));
    return p.leverage;
  });
  assert.ok(leverage[0] < leverage[1]);
});

test('scalp book shorts a breakdown in a 1h downtrend and never against the trend or the factor', () => {
  const { rows, series } = setup(-1),
    run = (trend1h, veto = flat) => {
      const state = fresh([SYM], [SCALP]);
      state.symbols[SYM].veto = veto;
      engine.step(state, { [SYM]: { bars: bars('5m', { rows, series }), price: 95, funding: [], trend: { '1h': trend1h } } }, 300000);
      return state;
    };
  const p = run(DOWN).positions[`scalp|${SYM}`];
  assert.ok(p && p.side === -1);
  assert.ok(p.why.some(line => line.includes('跌破布林下轨')));
  assert.equal(p.stop, 95 + 2.6); // close + trailAtr × ATR
  assert.ok(Math.abs(p.notional - Math.min((10000 * 0.0025) / (2.6 / 95), 7500)) < 1e-6);
  assert.match(run(UP).symbols[SYM].books.scalp.signal.detail, /1h 非空头/);
  assert.match(run(DOWN, bull).symbols[SYM].books.scalp.signal.detail, /因子反向/);
});

test('short PnL, fees and funding have the right signs', () => {
  const { rows, series } = setup(-1),
    state = fresh([SYM], [SCALP]);
  engine.step(state, { [SYM]: { bars: bars('5m', { rows, series }), price: 95, funding: [], trend: { '1h': DOWN } } }, 300000);
  const p = state.positions[`scalp|${SYM}`],
    entry = p.entryPrice;
  assert.ok(entry < 95, 'a short sells below the quote (slippage)');
  // positive funding: shorts receive it
  engine.step(state, { [SYM]: { price: 94, funding: [{ t: 400000, rate: 0.0001, mark: 94 }] } }, 500000);
  assert.ok(p.funding < 0);
  engine.flattenAll(state, { [SYM]: 90 }, 600000);
  const trade = state.trades[0],
    fill = 90 * (1 + bt.slippageFor(SYM));
  assert.ok(Math.abs(trade.pnl - (p.qty * (entry - fill) - trade.fees - p.funding)) < 1e-9);
  assert.ok(trade.pnl > 0 && trade.move > 0);
  assert.ok(Math.abs(engine.portfolioEquity(state) - (10000 + trade.pnl)) < 1e-9);
});

test('live stops close scalp positions between bars, but never trend positions', () => {
  const { rows, series } = setup(),
    state = fresh([SYM, 'ETHUSDT'], [TREND, SCALP]);
  state.risk.maxGross = 5;
  engine.step(
    state,
    {
      [SYM]: { bars: bars('5m', { rows, series }), price: 105, funding: [], trend: { '1h': UP } },
      ETHUSDT: { bars: bars('1h', { rows, series }), price: 105, funding: [], trend: { '4h': UP } },
    },
    300000,
  );
  assert.ok(state.positions[`scalp|${SYM}`] && state.positions['trend|ETHUSDT']);
  // price falls through both initial stops (105 − 2.6)
  const events = engine.checkStops(state, { [SYM]: 102, ETHUSDT: 102 }, 360000, { [SYM]: 101.9 });
  assert.equal(events.filter(e => e.type === 'EXIT').length, 1);
  assert.equal(state.trades[0].reason, 'stop');
  assert.equal(state.trades[0].exitPrice, 101.9 * (1 - bt.slippageFor(SYM)));
  assert.ok(state.positions['trend|ETHUSDT'], 'the trend book only exits on closed 1h bars');
});

test('one position per symbol across books, and total exposure is capped', () => {
  const { rows, series } = setup(),
    one = fresh([SYM], [TREND, SCALP]);
  engine.step(one, { [SYM]: { bars: { '1h': { rows, series }, '5m': { rows, series } }, price: 105, funding: [], trend: { '4h': UP, '1h': UP } } }, HOUR);
  assert.equal(Object.keys(one.positions).length, 1);
  assert.ok(one.positions[`trend|${SYM}`], 'the trend book goes first');
  assert.match(one.symbols[SYM].books.scalp.signal.detail, /该币已有持仓/);

  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'TRXUSDT', 'SUIUSDT', 'NEARUSDT'],
    state = fresh(symbols),
    m = {};
  for (const s of symbols) {
    state.symbols[s].veto = bull;
    m[s] = { bars: bars('1h', { rows, series }), price: 105, funding: [], trend: { '4h': UP } };
  }
  engine.step(state, m, HOUR);
  const gross = engine.grossExposure(state) / engine.portfolioEquity(state);
  assert.ok(gross <= state.risk.maxGross + 1e-9, `gross ${gross}`);
  assert.ok(Object.keys(state.positions).length < symbols.length);
  assert.ok(Object.values(state.symbols).some(s => /总仓位已满/.test(s.books.trend.signal?.detail)));
});

test('a bearish factor, a pause or the daily breaker block entries', () => {
  const { rows, series } = setup(),
    cases = [
      [s => (s.symbols[SYM].veto = bear), '因子反向'],
      [s => (s.paused = true), '已暂停'],
      [s => (s.breaker = { date: '1970-01-01' }), '日内熔断'],
      [s => (s.symbols[SYM].veto = null), '因子未就绪'],
    ];
  for (const [prepare, label] of cases) {
    const state = fresh();
    prepare(state);
    engine.step(state, { [SYM]: { bars: bars('1h', { rows, series }), price: 105, funding: [], trend: { '4h': UP } } }, HOUR);
    assert.equal(Object.keys(state.positions).length, 0);
    assert.match(state.symbols[SYM].books.trend.signal.detail, new RegExp(label));
  }
});

test('funding is charged only for settlements the position was held over, and only once', () => {
  const { rows, series } = setup(),
    state = fresh();
  engine.step(state, { [SYM]: { bars: bars('1h', { rows, series }), price: 105, funding: [{ t: HOUR - 1, rate: 0.01, mark: 105 }], trend: { '4h': UP } } }, HOUR);
  const p = state.positions[`trend|${SYM}`];
  assert.equal(p.funding, 0, 'funding before the entry is not charged');
  const funding = [{ t: 2 * HOUR, rate: 0.0001, mark: 106 }];
  engine.step(state, { [SYM]: { price: 106, funding } }, 2 * HOUR + 1000);
  engine.step(state, { [SYM]: { price: 106, funding } }, 2 * HOUR + 2000);
  assert.ok(Math.abs(p.funding - p.qty * 106 * 0.0001) < 1e-12);
});

test('a bar that closed too long ago is recorded but not traded', () => {
  const { rows, series } = setup(),
    state = fresh();
  engine.step(state, { [SYM]: { bars: bars('1h', { rows, series, actionable: false }), price: 105, funding: [], trend: { '4h': UP } } }, HOUR);
  assert.equal(Object.keys(state.positions).length, 0);
  assert.equal(state.symbols[SYM].books.trend.signal.type, 'STALE');
});

test('daily breaker trips on the loss limit and the report groups by UTC day', () => {
  const { rows, series } = setup(),
    state = fresh();
  engine.step(state, { [SYM]: { bars: bars('1h', { rows, series }), price: 105, funding: [], trend: { '4h': UP } } }, HOUR);
  const p = state.positions[`trend|${SYM}`],
    crash = 105 - (0.04 * 10000) / p.qty; // a 4% account loss
  engine.step(state, { [SYM]: { price: crash } }, 2 * HOUR);
  assert.ok(state.breaker);
  engine.flattenAll(state, { [SYM]: crash }, 3 * HOUR);
  const days = engine.dailyReport(state);
  assert.equal(days.length, 1);
  assert.equal(days[0].entries, 1);
  assert.equal(days[0].long, 1);
  assert.equal(days[0].exits, 1);
  assert.equal(state.trades[0].reason, 'manual');
});

test('v2 state migrates without losing the account or history', () => {
  const v2 = {
    version: 2,
    capital: 10000,
    cash: 10000,
    risk: { maxGross: 1.5, minNotionalShare: 0.05, maxDailyLoss: 0.03, maxDrawdown: 0.15, requireTrend4h: true },
    tiers: [],
    frame: '1h',
    createdAt: 1,
    peak: 10000,
    positions: {},
    symbols: { [SYM]: { price: 50000, lastBar: 7 * HOUR, lastFundingTime: 5, signal: { type: 'NONE' }, veto: flat, trend4h: DOWN, trades: 0, wins: 0, realized: 0, holdUnits: 0.018 } },
    trades: [],
    events: [{ t: 1, type: 'FILTER', msg: 'x' }],
    equity: [{ t: 1, eq: 10000, hold: 10000 }],
    lastRun: { at: 2 },
  };
  const v3 = engine.migrate(v2);
  assert.equal(v3.version, 3);
  assert.equal(v3.risk.requireTrend, true);
  assert.equal(v3.symbols[SYM].books.trend.lastBar, 7 * HOUR);
  assert.deepEqual(v3.books.map(b => b.key), ['trend']);
  assert.deepEqual(v3.symbols[SYM].trend['4h'], DOWN);
  assert.equal(v3.equity.length, 1);
  assert.equal(v3.events.length, 1);
  assert.equal(engine.portfolioEquity(v3), 10000);
});

test('adding symbols to a running account keeps the account and rebalances the hold benchmark at its current value', () => {
  const state = fresh([SYM]);
  state.symbols[SYM].price = 100;
  engine.step(state, { [SYM]: { price: 100, funding: [] } }, HOUR);
  engine.step(state, { [SYM]: { price: 120, funding: [] } }, 2 * HOUR);
  const before = state.equity.at(-1).hold;
  assert.ok(before > 11000);
  assert.deepEqual(engine.addSymbols(state, [SYM, 'MSTRUSDT'], 3 * HOUR), ['MSTRUSDT']);
  assert.deepEqual(engine.addSymbols(state, [SYM, 'MSTRUSDT'], 3 * HOUR), [], 'adding again is a no-op');
  assert.equal(state.symbols.MSTRUSDT.books.trend.lastBar, null);
  engine.step(state, { [SYM]: { price: 120, funding: [] }, MSTRUSDT: { price: 60, funding: [] } }, 4 * HOUR);
  const after = state.equity.at(-1).hold;
  // rebalancing pays the entry costs once more, nothing else changes
  assert.ok(Math.abs(after - before) < before * 0.002, `${before} → ${after}`);
  assert.equal(engine.portfolioEquity(state), 10000);
  assert.equal(state.events[0].type, 'ADD');
});
