// 0xKia Bot — paper trading engine. Pure state machine: no network, no clock, no file system, so it replays in tests.
//
// One USD-M futures account trades all symbols, long only:
//   - signal: the dashboard's enhanced BB + EMA200 strategy on closed 1h spot bars (shared strategyEntry / strategyExit
//     from public/backtest.js), plus a veto when the factor decision is bearish;
//   - size: risk-based. The position is sized so that hitting the initial ATR trailing stop costs a fixed share of
//     equity, and both that share and the leverage cap rise with how much the market confirms the trade (tiers below);
//   - fill: the perpetual's price at decision time, plus the backtest's slippage and taker fee; funding is charged when
//     a position is open at a funding timestamp;
//   - guards: total exposure cap, daily loss breaker (no new entries for the rest of the UTC day), drawdown pause.
// With sizing 'full' (one symbol, all equity, 1x), fills at the next bar's open and no funding/veto/guards, it
// reproduces simulateStrategy trade for trade.

const { bt } = require('./lib');

const FRAME = '1h';
const DEFAULT_PARAMS = { bbPeriod: 20, bbStd: 2, volExpansion: 1.05, trailAtr: 2.6, levCap: 1.8 };
// Conviction tiers. risk = equity lost if the initial stop is hit; cap = max position notional ÷ equity (leverage).
// Entries always need the 4h trend (requireTrend4h); a validated bullish factor decision raises the tier.
const TIERS = [
  { key: 'confirm', name: '共振', risk: 0.005, cap: 1.0, rule: '1h 突破 + 五道闸门 + 4h 多头排列（收盘 > EMA50 > EMA200）' },
  { key: 'strong', name: '强势', risk: 0.0075, cap: 1.5, rule: '再加因子决策看多（通过样本外验证）' },
];
const DEFAULT_RISK = {
  maxGross: 1.5, // all open notional ÷ equity
  minNotionalShare: 0.05, // skip entries smaller than 5% of equity (cap left over is too thin to matter)
  maxDailyLoss: 0.03, // UTC day
  maxDrawdown: 0.15, // from the equity peak → pause new entries until resumed by hand
  requireTrend4h: true, // only enter when the 4h trend is up (entries without it netted ~0 over 197 days of replay)
};
const MAX_TRADES = 1000;
const MAX_EVENTS = 400;
const MAX_EQUITY_POINTS = 6000; // hourly ≈ 8 months
const FILTER_LABEL = {
  trend: '趋势',
  vol: '波动',
  volume: '量能',
  flow: '资金流出',
  lev: '杠杆过热',
  factor: '因子看空',
  factorPending: '因子未就绪',
  paused: '已暂停',
  breaker: '日内熔断',
  full: '总仓位已满',
  trend4h: '4h 非多头',
};
const EXIT_LABEL = {
  band: '跌破布林下轨且在 EMA200 下',
  ema50: '收盘跌破 EMA50',
  trail: '触发 ATR 移动止损',
  overheat: '杠杆过热且资金流出',
  manual: '手动平仓',
};

function createState({ symbols, capital = 10000, params = DEFAULT_PARAMS, risk = DEFAULT_RISK, sizing = 'tiered', now }) {
  return {
    version: 2,
    name: '0xKia Bot',
    mode: 'paper',
    market: 'Binance USD-M 永续 · 只做多 · 分档杠杆',
    frame: FRAME,
    createdAt: now,
    capital,
    cash: capital, // wallet balance: realised PnL, fees and funding settle here
    params: { ...params },
    risk: { ...risk },
    sizing,
    tiers: TIERS,
    paused: false,
    pauseReason: null,
    peak: capital,
    day: null,
    breaker: null,
    positions: {},
    symbols: Object.fromEntries(
      symbols.map(s => [s, { price: null, lastBar: null, lastFundingTime: 0, signal: null, veto: null, trend4h: null, trades: 0, wins: 0, realized: 0, holdUnits: null }]),
    ),
    trades: [],
    events: [],
    equity: [],
    lastRun: null,
    controlId: null,
  };
}
const unrealized = state =>
  Object.entries(state.positions).reduce((sum, [symbol, p]) => sum + p.qty * ((state.symbols[symbol].price ?? p.entryPrice) - p.entryPrice), 0);
const portfolioEquity = state => state.cash + unrealized(state);
const grossExposure = state =>
  Object.entries(state.positions).reduce((sum, [symbol, p]) => sum + p.qty * (state.symbols[symbol].price ?? p.entryPrice), 0);
// Equal-weight buy-and-hold of the same symbols from the bot's first prices, with the same entry costs.
const holdEquity = state =>
  Object.values(state.symbols).reduce(
    (sum, s) => sum + (s.holdUnits && s.price ? s.holdUnits * s.price : state.capital / Object.keys(state.symbols).length),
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
function entryEvidence(row, series, i, m, symbolState) {
  const f = series.flow[i],
    z = series.levZ[i],
    atrX = series.atr[i] / series.avgAtr[i],
    widthX = series.width[i] / series.avgWidth[i],
    volX = row.v / series.avgVolume[i],
    veto = symbolState.veto;
  return [
    `1h 收盘 ${fmtPrice(row.c)}，最高 ${fmtPrice(row.h)} 突破布林上轨 ${fmtPrice(series.upper[i])}，站上 EMA200 ${fmtPrice(series.ema200[i])}`,
    `多头排列：收盘 > EMA50 ${fmtPrice(series.ema50[i])} > EMA200`,
    `波动扩张：ATR ${atrX.toFixed(2)}x / 带宽 ${widthX.toFixed(2)}x 均值`,
    `量能 ${volX.toFixed(2)}x 20 根均量 · 本根主动净流 ${f === null ? '--' : usd(f)}`,
    `OI 杠杆 Z ${z === null || z === undefined ? '--（无数据，不参与）' : z.toFixed(2)}`,
    `因子决策：${veto ? `${veto.label}${veto.score === null || veto.score === undefined ? '' : `（${veto.score >= 0 ? '+' : ''}${veto.score.toFixed(2)}）`}` : '--'}`,
    `4h 趋势：${m.trend4h ? m.trend4h.detail : '--'}`,
  ];
}
function chooseSize(state, symbol, m, row, series, i, equity) {
  if (state.sizing === 'full') return { notional: equity * (1 - bt.FEE), tier: TIERS[0], stopPct: null, why: '全仓 1x（回放模式）' };
  const veto = state.symbols[symbol].veto,
    tier = TIERS[veto?.key === 'bull' ? 1 : 0],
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
    stopPct,
    why: `档位「${tier.name}」：风险 ${(tier.risk * 100).toFixed(2)}% 净值，初始止损距离 ${(stopPct * 100).toFixed(2)}% → 仓位 ${usd(notional)}（${(notional / equity).toFixed(2)}x，受${limit}约束）`,
  };
}

function open(state, events, symbol, price, now, bar, size, evidence) {
  const fill = price * (1 + bt.slippageFor(symbol)),
    fee = size.notional * bt.FEE,
    equity = portfolioEquity(state);
  state.cash -= fee;
  state.positions[symbol] = {
    qty: size.notional / fill,
    entryPrice: fill,
    entryTime: now,
    entryBar: bar,
    entryEquity: equity,
    notional: size.notional,
    leverage: size.notional / equity,
    tier: size.tier.key,
    tierName: size.tier.name,
    highest: price, // raised to each later bar's high before the exit rules run
    stop: null,
    fees: fee,
    funding: 0,
    why: [...evidence, size.why],
  };
  addEvent(state, events, now, symbol, 'BUY', `开多 ${fmtPrice(fill)} · ${usd(size.notional)} · ${(size.notional / equity).toFixed(2)}x · ${size.tier.name}`, {
    why: state.positions[symbol].why,
  });
}
function close(state, events, symbol, price, now, bar, reason) {
  const p = state.positions[symbol],
    s = state.symbols[symbol],
    fill = price * (1 - bt.slippageFor(symbol)),
    gross = p.qty * (fill - p.entryPrice),
    fee = p.qty * fill * bt.FEE;
  state.cash += gross - fee;
  const pnl = gross - p.fees - fee - p.funding,
    trade = {
      symbol,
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
      move: (fill / p.entryPrice - 1) * 100, // price move captured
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
  delete state.positions[symbol];
  addEvent(state, events, now, symbol, 'EXIT', `平多 ${fmtPrice(fill)} · ${EXIT_LABEL[reason] || reason} · ${pnl >= 0 ? '+' : ''}${usd(pnl)}（${pct(trade.ret)} 净值）`);
  return trade;
}

// market[symbol] = {
//   rows, series   closed 1h spot bars (oldest first; the last is decided on) and bt.quantSeries over them
//   price          perpetual price at decision time (fill price before slippage)
//   funding        [{ t, rate, mark }] recent settled funding events
//   trend4h        { up, detail } from closed 4h bars
//   actionable     false when the bar closed too long ago to trade on (e.g. right after a restart)
//   error          set when this symbol's data could not be loaded
// }
function step(state, market, now) {
  const events = [],
    P = state.params;
  // 1. prices and funding
  for (const [symbol, s] of Object.entries(state.symbols)) {
    const m = market[symbol];
    if (!m) continue;
    if (Number.isFinite(m.price)) s.price = m.price;
    if (m.trend4h) s.trend4h = m.trend4h;
    for (const f of (m.funding || []).slice().sort((a, b) => a.t - b.t)) {
      if (f.t <= s.lastFundingTime || f.t > now) continue;
      s.lastFundingTime = f.t;
      const p = state.positions[symbol];
      if (p && p.entryTime < f.t) {
        const cost = p.qty * f.mark * f.rate; // longs pay a positive rate
        state.cash -= cost;
        p.funding += cost;
      }
    }
  }
  // 2. guards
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
  // 3. decisions on each symbol's latest closed bar: exits first so freed exposure is available to entries
  const fresh = Object.entries(state.symbols).filter(([symbol, s]) => {
      const m = market[symbol];
      return m && !m.error && m.rows?.length && m.series && (s.lastBar === null || m.rows.at(-1).t > s.lastBar);
    }),
    canFill = m => Number.isFinite(m.price) && m.actionable !== false,
    candidates = [];
  for (const [symbol, s] of fresh) {
    const m = market[symbol],
      rows = m.rows,
      i = rows.length - 1,
      row = rows[i],
      p = state.positions[symbol];
    if (p) {
      for (let k = i; k >= 0 && (s.lastBar === null || rows[k].t > s.lastBar); k--) p.highest = Math.max(p.highest, rows[k].h);
      p.stop = p.highest - P.trailAtr * m.series.atr[i];
      const reason = bt.strategyExit(row, m.series, i, P, true, true, p.highest);
      if (reason && canFill(m)) {
        close(state, events, symbol, m.price, now, row.t, reason);
        s.signal = { t: row.t, type: 'EXIT', detail: EXIT_LABEL[reason] };
      } else if (reason) {
        s.signal = { t: row.t, type: 'STALE', detail: `平仓信号（${EXIT_LABEL[reason]}）已过时，下根再判断` };
        addEvent(state, events, now, symbol, 'STALE', s.signal.detail);
      } else s.signal = { t: row.t, type: 'HOLD', detail: `持有 · 移动止损 ${fmtPrice(p.stop)}` };
    } else {
      const entry = bt.strategyEntry(row, m.series, i, P, true, true);
      if (!entry.signal) s.signal = { t: row.t, type: 'NONE', detail: '无突破信号' };
      else candidates.push({ symbol, s, m, i, row, failed: entry.failed });
    }
    s.lastBar = row.t;
  }
  // Higher-conviction setups get the remaining exposure first.
  const level = c => (c.m.trend4h?.up ? 1 : 0) + (c.s.veto?.key === 'bull' ? 1 : 0); // stronger setups first
  candidates.sort((a, b) => level(b) - level(a));
  for (const c of candidates) {
    const { symbol, s, m, i, row } = c,
      blockers = [...c.failed];
    if (state.sizing !== 'full') {
      if (!s.veto) blockers.push('factorPending');
      else if (s.veto.key === 'bear') blockers.push('factor');
      if (state.paused) blockers.push('paused');
      if (state.breaker) blockers.push('breaker');
      if (state.risk.requireTrend4h && !m.trend4h?.up) blockers.push('trend4h');
    }
    const equity = portfolioEquity(state),
      size = blockers.length ? null : chooseSize(state, symbol, m, row, m.series, i, equity);
    if (size && size.notional < equity * state.risk.minNotionalShare) blockers.push('full');
    if (blockers.length) {
      s.signal = { t: row.t, type: 'FILTER', detail: `突破被拦截：${blockers.map(k => FILTER_LABEL[k] || k).join('、')}` };
      addEvent(state, events, now, symbol, 'FILTER', s.signal.detail);
    } else if (!canFill(m)) {
      s.signal = { t: row.t, type: 'STALE', detail: '开仓信号已过时，未执行' };
      addEvent(state, events, now, symbol, 'STALE', s.signal.detail);
    } else {
      open(state, events, symbol, m.price, now, row.t, size, entryEvidence(row, m.series, i, m, s));
      s.signal = { t: row.t, type: 'BUY', detail: `开多 · ${size.tier.name} · ${(size.notional / equity).toFixed(2)}x` };
    }
  }
  // 4. benchmark and hourly equity point
  const n = Object.keys(state.symbols).length;
  for (const [symbol, s] of Object.entries(state.symbols))
    if (s.holdUnits === null && s.price) s.holdUnits = ((state.capital / n) * (1 - bt.FEE)) / (s.price * (1 + bt.slippageFor(symbol)));
  const eq = portfolioEquity(state);
  state.peak = Math.max(state.peak, eq);
  state.equity.push({ t: now, eq, hold: holdEquity(state), gross: grossExposure(state) / eq });
  if (state.equity.length > MAX_EQUITY_POINTS) state.equity.splice(0, state.equity.length - MAX_EQUITY_POINTS);
  return events;
}

// Manual kill switch: close every open position now. prices[symbol] = perpetual price.
function flattenAll(state, prices, now) {
  const events = [];
  for (const symbol of Object.keys(state.positions)) {
    const price = prices[symbol];
    if (!Number.isFinite(price)) {
      addEvent(state, events, now, symbol, 'ERROR', '手动平仓失败：没有当前价格');
      continue;
    }
    state.symbols[symbol].price = price;
    close(state, events, symbol, price, now, state.symbols[symbol].lastBar, 'manual');
  }
  return events;
}

// One row per UTC day: equity at the first and last hourly point, plus that day's entries and exits.
function dailyReport(state) {
  const days = new Map(),
    day = t => {
      const key = utcDate(t);
      if (!days.has(key)) days.set(key, { date: key, open: null, close: null, entries: 0, exits: 0, wins: 0, realized: 0, fees: 0, funding: 0 });
      return days.get(key);
    };
  let prevClose = state.capital;
  for (const p of state.equity) {
    const d = day(p.t);
    if (d.open === null) d.open = prevClose;
    d.close = p.eq;
    prevClose = p.eq;
  }
  for (const t of state.trades) {
    day(t.entryTime).entries++;
    const d = day(t.exitTime);
    d.exits++;
    if (t.pnl > 0) d.wins++;
    d.realized += t.pnl;
  }
  for (const [symbol, p] of Object.entries(state.positions)) day(p.entryTime).entries++;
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
    wins = state.trades.filter(t => t.pnl > 0).length;
  return {
    equity: eq,
    pnl: eq - state.capital,
    returnPct: (eq / state.capital - 1) * 100,
    holdPct: (holdEquity(state) / state.capital - 1) * 100,
    maxDrawdown: maxDrawdown * 100,
    open: Object.keys(state.positions).length,
    gross: grossExposure(state) / eq,
    trades,
    winRate: trades ? (wins / trades) * 100 : null,
    fees: state.trades.reduce((n, t) => n + t.fees, 0) + Object.values(state.positions).reduce((n, p) => n + p.fees, 0),
    funding: state.trades.reduce((n, t) => n + t.funding, 0) + Object.values(state.positions).reduce((n, p) => n + p.funding, 0),
  };
}

module.exports = {
  FRAME,
  DEFAULT_PARAMS,
  DEFAULT_RISK,
  TIERS,
  FILTER_LABEL,
  EXIT_LABEL,
  createState,
  step,
  flattenAll,
  dailyReport,
  summary,
  portfolioEquity,
  grossExposure,
};
