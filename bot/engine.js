// 0xKia Bot — paper trading engine. Pure state machine: no network, no clock, no file system, so it replays in tests.
//
// One USD-M futures account, two books sharing capital and risk limits:
//   trend  1h bars, long only, needs a 4h uptrend. Exits are decided on closed 1h bars (identical to the backtest).
//   scalp  5m bars, long AND short, trades only in the direction of the 1h trend. Checked every minute: a stop that
//          the live price crosses closes the position at once, without waiting for the bar to close.
// Both books use the dashboard's enhanced BB + EMA200 rules (shared strategyEntry / strategyExit; the short rules are
// the long rules mirrored). A factor decision pointing the other way blocks the entry; one pointing the same way
// raises the tier. Positions are risk-sized: hitting the initial ATR stop costs a fixed share of equity.
// Guards: one position per symbol, total exposure cap, daily loss breaker, drawdown pause.
// Fills: perpetual price at decision time ± slippage, taker fee both ways, real funding (longs pay positive rates,
// shorts receive them).

const { bt } = require('./lib');

const DEFAULT_PARAMS = { bbPeriod: 20, bbStd: 2, volExpansion: 1.05, trailAtr: 2.6, levCap: 1.8 };
const BOOKS = [
  {
    key: 'trend',
    name: '趋势 1h',
    frame: '1h',
    sides: [1],
    trendFrame: '4h',
    intrabarStop: false,
    logFilters: true,
    tiers: [
      { key: 'base', name: '趋势', risk: 0.005, cap: 1.0, rule: '1h 突破 + 五道闸门 + 4h 多头排列' },
      { key: 'strong', name: '趋势+因子', risk: 0.0075, cap: 1.5, rule: '再加因子决策看多（通过样本外验证）' },
    ],
  },
  {
    key: 'scalp',
    name: '短线 5m',
    frame: '5m',
    sides: [1, -1],
    trendFrame: '1h',
    intrabarStop: true,
    logFilters: false, // a 5m book would flood the log; its latest verdict is on each symbol card instead
    tiers: [
      { key: 'base', name: '短线', risk: 0.0025, cap: 0.75, rule: '5m 突破/跌破 + 五道闸门 + 与 1h 趋势同向' },
      { key: 'strong', name: '短线+因子', risk: 0.004, cap: 1.0, rule: '再加因子决策同向（通过样本外验证）' },
    ],
  },
];
const DEFAULT_RISK = {
  maxGross: 1.5, // all open notional ÷ equity
  minNotionalShare: 0.03, // skip entries smaller than 3% of equity
  maxDailyLoss: 0.03, // UTC day
  maxDrawdown: 0.15, // from the equity peak → pause new entries until resumed by hand
  requireTrend: true, // entries must agree with the book's higher-frame trend
};
const MAX_TRADES = 2000;
const MAX_EVENTS = 400;
const EQUITY_EVERY = 15 * 60000;
const MAX_EQUITY_POINTS = 20000; // 15-minute points ≈ 200 days
const FILTER_LABEL = {
  trend: '趋势',
  vol: '波动',
  volume: '量能',
  flow: '资金流向',
  lev: '杠杆过热',
  factor: '因子反向',
  factorPending: '因子未就绪',
  paused: '已暂停',
  breaker: '日内熔断',
  full: '总仓位已满',
  held: '该币已有持仓',
  htf: '大周期趋势不符',
};
const EXIT_LABEL = {
  band: '反向突破布林带',
  ema50: '收盘穿越 EMA50',
  trail: '收盘触发 ATR 移动止损',
  stop: '实时价格触发止损',
  overheat: '杠杆过热且资金反向',
  manual: '手动平仓',
};
const SIDE = { 1: '多', '-1': '空' };

function createState({ symbols, capital = 10000, params = DEFAULT_PARAMS, risk = DEFAULT_RISK, books = BOOKS, sizing = 'tiered', now }) {
  return {
    version: 3,
    name: '0xKia Bot',
    mode: 'paper',
    market: marketLabel(books),
    createdAt: now,
    capital,
    cash: capital, // wallet: realised PnL, fees and funding settle here
    params: { ...params },
    risk: { ...risk },
    books: books.map(b => ({ ...b })),
    sizing,
    paused: false,
    pauseReason: null,
    peak: capital,
    day: null,
    breaker: null,
    positions: {}, // key `${book}|${symbol}`
    symbols: Object.fromEntries(symbols.map(s => [s, newSymbol(books)])),
    trades: [],
    events: [],
    equity: [],
    lastRun: null,
    controlId: null,
  };
}
const marketLabel = books =>
  `Binance USD-M 永续 · ${books.map(b => b.name).join(' + ')} · ${books.some(b => b.sides.includes(-1)) ? '多空双向' : '只做多'} · 按风险定仓`;
function newSymbol(books) {
  return {
    price: null,
    lastFundingTime: 0,
    veto: null,
    trend: {},
    books: Object.fromEntries(books.map(b => [b.key, { lastBar: null, signal: null }])),
    trades: 0,
    wins: 0,
    realized: 0,
    holdUnits: null,
  };
}
// v2 → v3: keep the account, history and log; v2 only had the long 1h book, keyed by symbol.
function migrate(state, books = BOOKS.filter(b => b.key === 'trend')) {
  if (state.version === 3) return state;
  if (state.version !== 2) throw new Error(`unknown bot state version ${state.version}`);
  const next = { ...state, version: 3, market: marketLabel(books), books: books.map(b => ({ ...b })) };
  next.risk = { ...DEFAULT_RISK, ...state.risk, requireTrend: state.risk.requireTrend4h ?? true };
  delete next.risk.requireTrend4h;
  delete next.tiers;
  delete next.frame;
  next.positions = Object.fromEntries(
    Object.entries(state.positions).map(([symbol, p]) => [`trend|${symbol}`, { ...p, book: 'trend', symbol, side: 1, extreme: p.highest }]),
  );
  next.symbols = Object.fromEntries(
    Object.entries(state.symbols).map(([symbol, s]) => {
      const fresh = newSymbol(books);
      fresh.books.trend = { lastBar: s.lastBar, signal: s.signal };
      return [symbol, { ...fresh, price: s.price, lastFundingTime: s.lastFundingTime, veto: s.veto, trend: s.trend4h ? { '4h': s.trend4h } : {}, trades: s.trades, wins: s.wins, realized: s.realized, holdUnits: s.holdUnits }];
    }),
  );
  next.trades = state.trades.map(t => ({ ...t, book: 'trend', side: 1 }));
  return next;
}

// New symbols join a running account flat. The equal-weight hold benchmark is rebalanced at that moment: its current
// value is spread evenly over every symbol again at the next prices (holdBase then takes the place of capital).
function addSymbols(state, symbols, now) {
  const added = symbols.filter(symbol => !state.symbols[symbol]);
  if (!added.length) return added;
  const held = Object.values(state.symbols).some(s => s.holdUnits !== null);
  if (held) state.holdBase = holdEquity(state);
  for (const s of Object.values(state.symbols)) s.holdUnits = null;
  for (const symbol of added) state.symbols[symbol] = newSymbol(state.books);
  state.events.unshift({
    t: now,
    symbol: null,
    type: 'ADD',
    msg: `新增观察标的 ${added.map(x => x.replace('USDT', '')).join('、')}${held ? `；等权持有基准按当时价值 $${state.holdBase.toFixed(2)} 重新等权分配` : ''}`,
  });
  return added;
}

const bookOf = (state, key) => state.books.find(b => b.key === key);
const markOf = (state, p) => state.symbols[p.symbol].price ?? p.entryPrice;
const unrealized = state => Object.values(state.positions).reduce((sum, p) => sum + p.side * p.qty * (markOf(state, p) - p.entryPrice), 0);
const portfolioEquity = state => state.cash + unrealized(state);
const grossExposure = state => Object.values(state.positions).reduce((sum, p) => sum + p.qty * markOf(state, p), 0);
// Equal-weight buy-and-hold of the same symbols from the bot's first prices, with the same entry costs.
const holdEquity = state =>
  Object.values(state.symbols).reduce(
    (sum, s) => sum + (s.holdUnits && s.price ? s.holdUnits * s.price : (state.holdBase ?? state.capital) / Object.keys(state.symbols).length),
    0,
  );
const utcDate = t => new Date(t).toISOString().slice(0, 10);
const fmtPrice = p => (p >= 1000 ? p.toFixed(1) : p >= 1 ? p.toFixed(3) : p.toFixed(5));
const pct = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
const usd = v => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

function addEvent(state, events, now, symbol, type, msg, extra) {
  const event = { t: now, symbol, type, msg, ...extra };
  events.push(event);
  state.events.unshift(event);
  if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;
}

// Why the strategy took this bar, in numbers, so every entry can be audited later.
function entryEvidence(book, side, row, series, i, symbolState) {
  const f = series.flow[i],
    z = series.levZ[i],
    veto = symbolState.veto,
    trend = symbolState.trend[book.trendFrame],
    long = side > 0;
  return [
    long
      ? `${book.frame} 收盘 ${fmtPrice(row.c)}，最高 ${fmtPrice(row.h)} 突破布林上轨 ${fmtPrice(series.upper[i])}，站上 EMA200 ${fmtPrice(series.ema200[i])}`
      : `${book.frame} 收盘 ${fmtPrice(row.c)}，最低 ${fmtPrice(row.l)} 跌破布林下轨 ${fmtPrice(series.lower[i])}，位于 EMA200 ${fmtPrice(series.ema200[i])} 之下`,
    long ? `多头排列：收盘 > EMA50 ${fmtPrice(series.ema50[i])} > EMA200` : `空头排列：收盘 < EMA50 ${fmtPrice(series.ema50[i])} < EMA200`,
    `波动扩张：ATR ${(series.atr[i] / series.avgAtr[i]).toFixed(2)}x / 带宽 ${(series.width[i] / series.avgWidth[i]).toFixed(2)}x 均值`,
    `量能 ${(row.v / series.avgVolume[i]).toFixed(2)}x 20 根均量 · 本根主动净流 ${f === null ? '--' : usd(f)}`,
    `OI 杠杆 Z ${z === null || z === undefined ? '--（无数据，不参与）' : z.toFixed(2)}`,
    `因子决策：${veto ? `${veto.label}${veto.score === null || veto.score === undefined ? '' : `（${veto.score >= 0 ? '+' : ''}${veto.score.toFixed(2)}）`}` : '--'}`,
    `${book.trendFrame} 趋势：${trend ? trend.detail : '--'}`,
  ];
}
function chooseSize(state, book, side, symbol, row, series, i, equity) {
  if (state.sizing === 'full') return { notional: equity * (1 - bt.FEE), tier: book.tiers[0], why: '全仓 1x（回放模式）' };
  const veto = state.symbols[symbol].veto,
    agrees = veto?.key === (side > 0 ? 'bull' : 'bear'),
    tier = book.tiers[agrees ? 1 : 0],
    stopPct = (state.params.trailAtr * series.atr[i]) / row.c,
    byRisk = (equity * tier.risk) / stopPct,
    byCap = equity * tier.cap,
    // entry fee and slippage lower equity at once, so leave room for them: gross + N ≤ maxGross · (equity − N · cost)
    room = Math.max(0, (equity * state.risk.maxGross - grossExposure(state)) / (1 + state.risk.maxGross * (bt.FEE + bt.slippageFor(symbol)))),
    notional = Math.min(byRisk, byCap, room),
    limit = notional === room ? '总仓位上限' : notional === byCap ? `${tier.cap}x 杠杆上限` : `${(tier.risk * 100).toFixed(2)}% 风险预算`;
  return {
    notional,
    tier,
    why: `档位「${tier.name}」：风险 ${(tier.risk * 100).toFixed(2)}% 净值，初始止损距离 ${(stopPct * 100).toFixed(2)}% → 仓位 ${usd(notional)}（${(notional / equity).toFixed(2)}x，受${limit}约束）`,
  };
}

function open(state, events, book, side, symbol, price, now, bar, size, evidence, stop) {
  const fill = price * (1 + side * bt.slippageFor(symbol)),
    fee = size.notional * bt.FEE,
    equity = portfolioEquity(state),
    key = `${book.key}|${symbol}`;
  state.cash -= fee;
  state.positions[key] = {
    book: book.key,
    symbol,
    side,
    qty: size.notional / fill,
    entryPrice: fill,
    entryTime: now,
    entryBar: bar,
    entryEquity: equity,
    notional: size.notional,
    leverage: size.notional / equity,
    tier: size.tier.key,
    tierName: size.tier.name,
    extreme: price, // highest high (long) / lowest low (short); updated with each later bar before exits run
    stop,
    fees: fee,
    funding: 0,
    why: [...evidence, size.why],
  };
  addEvent(state, events, now, symbol, side > 0 ? 'BUY' : 'SELL', `${book.name} 开${SIDE[side]} ${fmtPrice(fill)} · ${usd(size.notional)} · ${(size.notional / equity).toFixed(2)}x · ${size.tier.name}`, {
    why: state.positions[key].why,
    book: book.key,
  });
}
function close(state, events, key, price, now, bar, reason) {
  const p = state.positions[key],
    s = state.symbols[p.symbol],
    book = bookOf(state, p.book),
    fill = price * (1 - p.side * bt.slippageFor(p.symbol)),
    gross = p.side * p.qty * (fill - p.entryPrice),
    fee = p.qty * fill * bt.FEE;
  state.cash += gross - fee;
  const pnl = gross - p.fees - fee - p.funding,
    trade = {
      symbol: p.symbol,
      book: p.book,
      side: p.side,
      entryTime: p.entryTime,
      entryBar: p.entryBar,
      entryPrice: p.entryPrice,
      exitTime: now,
      exitBar: bar,
      exitPrice: fill,
      notional: p.notional,
      leverage: p.leverage,
      tier: p.tierName,
      pnl,
      ret: (pnl / p.entryEquity) * 100, // effect on the account
      move: p.side * (fill / p.entryPrice - 1) * 100, // favourable price move captured
      fees: p.fees + fee,
      funding: p.funding,
      reason,
      why: p.why,
    };
  state.trades.unshift(trade);
  if (state.trades.length > MAX_TRADES) state.trades.length = MAX_TRADES;
  s.trades++;
  if (pnl > 0) s.wins++;
  s.realized += pnl;
  delete state.positions[key];
  addEvent(state, events, now, p.symbol, 'EXIT', `${book?.name || p.book} 平${SIDE[p.side]} ${fmtPrice(fill)} · ${EXIT_LABEL[reason] || reason} · ${pnl >= 0 ? '+' : ''}${usd(pnl)}（${pct(trade.ret)} 净值）`, { book: p.book });
  return trade;
}

function updatePrices(state, market, now) {
  for (const [symbol, s] of Object.entries(state.symbols)) {
    const m = market[symbol];
    if (!m) continue;
    if (Number.isFinite(m.price)) s.price = m.price;
    if (m.trend) Object.assign(s.trend, m.trend);
    for (const f of (m.funding || []).slice().sort((a, b) => a.t - b.t)) {
      if (f.t <= s.lastFundingTime || f.t > now) continue;
      s.lastFundingTime = f.t;
      for (const p of Object.values(state.positions))
        if (p.symbol === symbol && p.entryTime < f.t) {
          const cost = p.side * p.qty * f.mark * f.rate; // longs pay a positive rate, shorts receive it
          state.cash -= cost;
          p.funding += cost;
        }
    }
  }
}
function guards(state, events, now) {
  const equityNow = portfolioEquity(state),
    date = utcDate(now);
  state.peak = Math.max(state.peak, equityNow);
  if (!state.day || state.day.date !== date) {
    state.day = { date, startEquity: equityNow };
    if (state.breaker && state.breaker.date !== date) state.breaker = null;
  }
  if (!state.breaker && state.risk.maxDailyLoss < 1 && equityNow <= state.day.startEquity * (1 - state.risk.maxDailyLoss)) {
    state.breaker = { date, equity: equityNow, at: now };
    addEvent(state, events, now, null, 'BREAKER', `组合今日亏损已达 ${(state.risk.maxDailyLoss * 100).toFixed(0)}%，今天（UTC）不再开新仓，持仓照常管理`);
  }
  if (!state.paused && state.risk.maxDrawdown < 1 && equityNow <= state.peak * (1 - state.risk.maxDrawdown)) {
    state.paused = true;
    state.pauseReason = `从高点回撤超过 ${(state.risk.maxDrawdown * 100).toFixed(0)}%，自动暂停开新仓`;
    addEvent(state, events, now, null, 'PAUSE', state.pauseReason);
  }
}
function recordEquity(state, now) {
  const n = Object.keys(state.symbols).length;
  for (const [symbol, s] of Object.entries(state.symbols))
    if (s.holdUnits === null && s.price) s.holdUnits = (((state.holdBase ?? state.capital) / n) * (1 - bt.FEE)) / (s.price * (1 + bt.slippageFor(symbol)));
  const eq = portfolioEquity(state);
  state.peak = Math.max(state.peak, eq);
  const point = { t: now, eq, hold: holdEquity(state), gross: grossExposure(state) / eq },
    last = state.equity.at(-1);
  // one point per 15 minutes: within a slot the latest value replaces the slot's point (it keeps the slot's time)
  if (last && now - last.t < EQUITY_EVERY && utcDate(last.t) === utcDate(now)) state.equity[state.equity.length - 1] = { ...point, t: last.t };
  else state.equity.push(point);
  if (state.equity.length > MAX_EQUITY_POINTS) state.equity.splice(0, state.equity.length - MAX_EQUITY_POINTS);
}

// Every minute: prices[symbol] = live perpetual price. Closes intrabar-stop books whose stop the price crossed.
// With `fills` (replay), fills[symbol] gives the price to fill at instead (e.g. the open after a gap through the stop).
function checkStops(state, prices, now, fills = {}) {
  const events = [];
  for (const [symbol, price] of Object.entries(prices)) if (Number.isFinite(price) && state.symbols[symbol]) state.symbols[symbol].price = price;
  for (const [key, p] of Object.entries(state.positions)) {
    const book = bookOf(state, p.book),
      price = prices[p.symbol];
    if (!book?.intrabarStop || !Number.isFinite(price) || !Number.isFinite(p.stop)) continue;
    if (p.side > 0 ? price <= p.stop : price >= p.stop) close(state, events, key, fills[p.symbol] ?? price, now, null, 'stop');
  }
  if (events.length) {
    guards(state, events, now);
    recordEquity(state, now);
  }
  return events;
}

// market[symbol] = {
//   price      perpetual price at decision time (fill price before slippage)
//   funding    [{ t, rate, mark }] recent settled funding events
//   trend      { [frame]: { up, down, detail } } higher-frame trend from closed bars
//   bars       { [frame]: { rows, series, i?, actionable? } } closed bars of a book's frame and bt.quantSeries over them;
//              i (default rows.length − 1) is the bar to decide on; actionable: false when it closed too long ago.
//   error      set when this symbol's data could not be loaded
// }
// A book is evaluated for a symbol only when market[symbol].bars[book.frame] holds a bar it has not seen yet.
function step(state, market, now) {
  const events = [],
    P = state.params;
  updatePrices(state, market, now);
  guards(state, events, now);
  const canFill = (m, b) => Number.isFinite(m.price) && b.actionable !== false,
    candidates = [];
  for (const book of state.books)
    for (const [symbol, s] of Object.entries(state.symbols)) {
      const m = market[symbol],
        b = m && !m.error ? m.bars?.[book.frame] : null;
      if (!b?.rows?.length || !b.series) continue;
      const i = b.i ?? b.rows.length - 1,
        row = b.rows[i],
        mine = s.books[book.key];
      if (mine.lastBar !== null && row.t <= mine.lastBar) continue; // already handled
      const key = `${book.key}|${symbol}`,
        p = state.positions[key];
      if (p) {
        for (let k = i; k >= 0 && (mine.lastBar === null || b.rows[k].t > mine.lastBar) && b.rows[k].t > p.entryBar; k--)
          p.extreme = p.side > 0 ? Math.max(p.extreme, b.rows[k].h) : Math.min(p.extreme, b.rows[k].l);
        p.stop = p.extreme - p.side * P.trailAtr * b.series.atr[i];
        const reason = bt.strategyExit(row, b.series, i, P, true, true, p.extreme, p.side);
        if (reason && canFill(m, b)) {
          close(state, events, key, m.price, now, row.t, reason);
          mine.signal = { t: row.t, type: 'EXIT', detail: EXIT_LABEL[reason] };
        } else if (reason) {
          mine.signal = { t: row.t, type: 'STALE', detail: `平仓信号（${EXIT_LABEL[reason]}）已过时，下根再判断` };
          addEvent(state, events, now, symbol, 'STALE', `${book.name} ${mine.signal.detail}`);
        } else mine.signal = { t: row.t, type: 'HOLD', detail: `持${SIDE[p.side]} · 止损 ${fmtPrice(p.stop)}` };
      } else {
        let found = null;
        for (const side of book.sides) {
          const entry = bt.strategyEntry(row, b.series, i, P, true, true, side);
          if (entry.signal) found = { side, failed: entry.failed };
        }
        if (!found) mine.signal = { t: row.t, type: 'NONE', detail: '无信号' };
        else candidates.push({ book, symbol, s, m, b, i, row, ...found });
      }
      mine.lastBar = row.t;
    }
  // Higher-conviction setups get the remaining exposure first; the trend book before the scalp book on ties.
  const level = c => (c.s.veto?.key === (c.side > 0 ? 'bull' : 'bear') ? 1 : 0);
  candidates.sort((a, b) => level(b) - level(a) || state.books.indexOf(a.book) - state.books.indexOf(b.book));
  for (const c of candidates) {
    const { book, symbol, s, m, b, i, row, side } = c,
      mine = s.books[book.key],
      blockers = [...c.failed];
    if (state.sizing !== 'full') {
      const trend = s.trend[book.trendFrame];
      if (state.risk.requireTrend && !(side > 0 ? trend?.up : trend?.down)) blockers.push('htf');
      if (!s.veto) blockers.push('factorPending');
      else if (s.veto.key === (side > 0 ? 'bear' : 'bull')) blockers.push('factor');
      if (Object.values(state.positions).some(p => p.symbol === symbol)) blockers.push('held');
      if (state.paused) blockers.push('paused');
      if (state.breaker) blockers.push('breaker');
    }
    const equity = portfolioEquity(state),
      size = blockers.length ? null : chooseSize(state, book, side, symbol, row, b.series, i, equity);
    if (size && size.notional < equity * state.risk.minNotionalShare) blockers.push('full');
    const label = `${side > 0 ? '突破' : '跌破'}（${SIDE[side]}）`;
    if (blockers.length) {
      const names = blockers.map(k => (k === 'htf' ? `${book.trendFrame} ${side > 0 ? '非多头' : '非空头'}` : FILTER_LABEL[k] || k));
      mine.signal = { t: row.t, type: 'FILTER', detail: `${label}被拦截：${names.join('、')}` };
      if (book.logFilters) addEvent(state, events, now, symbol, 'FILTER', `${book.name} ${mine.signal.detail}`);
    } else if (!canFill(m, b)) {
      mine.signal = { t: row.t, type: 'STALE', detail: `${label}信号已过时，未执行` };
      addEvent(state, events, now, symbol, 'STALE', `${book.name} ${mine.signal.detail}`);
    } else {
      const stop = row.c - side * P.trailAtr * b.series.atr[i];
      open(state, events, book, side, symbol, m.price, now, row.t, size, entryEvidence(book, side, row, b.series, i, s), stop);
      mine.signal = { t: row.t, type: side > 0 ? 'BUY' : 'SELL', detail: `开${SIDE[side]} · ${size.tier.name} · ${(size.notional / equity).toFixed(2)}x` };
    }
  }
  recordEquity(state, now);
  return events;
}

// Manual kill switch: close every open position now. prices[symbol] = perpetual price.
function flattenAll(state, prices, now) {
  const events = [];
  for (const [key, p] of Object.entries(state.positions)) {
    const price = prices[p.symbol];
    if (!Number.isFinite(price)) {
      addEvent(state, events, now, p.symbol, 'ERROR', '手动平仓失败：没有当前价格');
      continue;
    }
    state.symbols[p.symbol].price = price;
    close(state, events, key, price, now, null, 'manual');
  }
  return events;
}

// One row per UTC day: equity at the day's first and last point, plus that day's entries and exits.
function dailyReport(state) {
  const days = new Map(),
    day = t => {
      const key = utcDate(t);
      if (!days.has(key)) days.set(key, { date: key, open: null, close: null, entries: 0, exits: 0, wins: 0, realized: 0, long: 0, short: 0 });
      return days.get(key);
    };
  let prevClose = state.capital;
  for (const p of state.equity) {
    const d = day(p.t);
    if (d.open === null) d.open = prevClose;
    d.close = p.eq;
    prevClose = p.eq;
  }
  const entry = (t, side) => {
    const d = day(t);
    d.entries++;
    d[side > 0 ? 'long' : 'short']++;
  };
  for (const t of state.trades) {
    entry(t.entryTime, t.side ?? 1);
    const d = day(t.exitTime);
    d.exits++;
    if (t.pnl > 0) d.wins++;
    d.realized += t.pnl;
  }
  for (const p of Object.values(state.positions)) entry(p.entryTime, p.side);
  return [...days.values()]
    .map(d => ({ ...d, pnl: d.open === null ? 0 : d.close - d.open, ret: d.open ? (d.close / d.open - 1) * 100 : 0 }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

function summary(state) {
  const eq = portfolioEquity(state);
  let peak = state.capital,
    maxDrawdown = 0;
  for (const p of state.equity) {
    peak = Math.max(peak, p.eq);
    maxDrawdown = Math.max(maxDrawdown, 1 - p.eq / peak);
  }
  const trades = state.trades.length,
    wins = state.trades.filter(t => t.pnl > 0).length,
    positions = Object.values(state.positions),
    byBook = Object.fromEntries(
      state.books.map(b => {
        const list = state.trades.filter(t => (t.book ?? 'trend') === b.key);
        return [b.key, { trades: list.length, wins: list.filter(t => t.pnl > 0).length, pnl: list.reduce((n, t) => n + t.pnl, 0) }];
      }),
    );
  return {
    equity: eq,
    pnl: eq - state.capital,
    returnPct: (eq / state.capital - 1) * 100,
    holdPct: (holdEquity(state) / state.capital - 1) * 100,
    maxDrawdown: maxDrawdown * 100,
    open: positions.length,
    long: positions.filter(p => p.side > 0).length,
    short: positions.filter(p => p.side < 0).length,
    gross: grossExposure(state) / eq,
    trades,
    winRate: trades ? (wins / trades) * 100 : null,
    fees: state.trades.reduce((n, t) => n + t.fees, 0) + positions.reduce((n, p) => n + p.fees, 0),
    funding: state.trades.reduce((n, t) => n + t.funding, 0) + positions.reduce((n, p) => n + p.funding, 0),
    byBook,
  };
}

module.exports = {
  DEFAULT_PARAMS,
  DEFAULT_RISK,
  BOOKS,
  FILTER_LABEL,
  EXIT_LABEL,
  createState,
  addSymbols,
  migrate,
  step,
  checkStops,
  flattenAll,
  dailyReport,
  summary,
  portfolioEquity,
  grossExposure,
};
