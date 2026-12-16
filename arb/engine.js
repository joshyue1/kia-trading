// Entropy × Arcus paper arbitrage: long the spot Stock Token on Arcus, short the same stock's perpetual on Entropy.
// Price risk cancels; the pair earns the funding that Entropy longs pay shorts, plus any price gap that closes in our favour.
// Pure state machine (no I/O) so it can be tested; arb/run.js feeds it one market snapshot per minute.
//
// snapshot = { [symbol]: { entropy: { bid, ask, mid, oracle, funding }, arcus: { buy, sell, ref, feeBps } | null,
//                          funding: [{ t, rate }] (hourly history, oldest first), error?: string } }
// Prices are per share in USD(G). arcus.buy / arcus.sell are all-in prices from Arcus quotes (protocol fee and gas included).

const HOUR = 36e5;
const DAY = 24 * HOUR;
const RULES = {
  capital: 10000,
  pairNotional: 2000, // USD per pair (spot leg; the perp short is the same size)
  perpLeverage: 3, // perp margin = notional / 3, so the short survives a ~25% squeeze before top-ups
  maxPairs: 3, // 3 × (2000 + 667) = $8,000 deployed, the rest is the margin reserve
  entropyTaker: 0.0001, // HIP-3 growth mode taker ≈ 0.009%; rounded up
  holdHours: 168, // carry horizon (7 days) used to judge whether a pair pays for its round-trip cost
  minEdge: 0.001, // open a carry pair when expected carry − round-trip cost ≥ 10 bp
  spreadEdge: 0.003, // open a spread pair when Entropy bid is ≥ 30 bp above the all-in Arcus buy (after fees)
  priceTolerance: 0.03, // Arcus vs Entropy price gap above this = bad data (share multiplier, empty liquidity), never traded
  maxHoldDays: 30,
  marginTopUp: 0.5, // perp loss eats half the margin → move reserve cash to it (live: a cross-chain transfer)
  marginStop: 0.8, // ...and close the pair if no reserve is left and the loss reaches 80% of margin
};
const EQUITY_EVERY = 15 * 60000;
const MAX_EQUITY_POINTS = 4000;
const HISTORY_EVERY = 15 * 60000;
const HISTORY_SPAN = 7 * DAY;

const bp = x => `${x >= 0 ? '+' : ''}${(x * 1e4).toFixed(1)} bp`;
const usd = (v, d = 2) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(d)}`;
const annual = hourly => hourly * 24 * 365;
const utcDate = t => new Date(t).toISOString().slice(0, 10);

function createState({ now, rules = {} }) {
  const r = { ...RULES, ...rules };
  return {
    version: 1,
    name: 'Entropy × Arcus 套利',
    mode: 'paper',
    createdAt: now,
    rules: r,
    capital: r.capital,
    cash: r.capital,
    peak: r.capital,
    paused: false,
    pauseReason: null,
    symbols: {}, // per symbol: last quotes, funding stats, signal, spread history
    positions: {}, // by symbol
    trades: [],
    events: [],
    equity: [],
    days: {}, // UTC date → { funding, opened, closed, realized }
    lastRun: null,
    controlId: null,
  };
}

/* ---------- funding statistics ---------- */
function avgRate(history, now, hours) {
  const from = now - hours * HOUR,
    rows = history.filter(f => f.t > from);
  return rows.length ? { avg: rows.reduce((s, f) => s + f.rate, 0) / rows.length, n: rows.length } : { avg: null, n: 0 };
}
function fundingStats(history, now) {
  const d1 = avgRate(history, now, 24),
    d7 = avgRate(history, now, 168),
    d30 = avgRate(history, now, 720),
    month = history.filter(f => f.t > now - 720 * HOUR);
  return {
    avg24h: d1.avg,
    avg7d: d7.avg,
    avg30d: d30.avg,
    hours30d: d30.n,
    sum30d: month.reduce((s, f) => s + f.rate, 0), // what a short held for the whole 30 days collected, as a fraction of notional
    positiveShare: month.length ? month.filter(f => f.rate > 0).length / month.length : null,
  };
}

/* ---------- one symbol: is the data usable, what would a pair earn ---------- */
function evaluate(rules, m, stats) {
  const e = m?.entropy,
    a = m?.arcus;
  if (m?.error) return { ok: false, reason: m.error };
  if (!e || !(e.bid > 0) || !(e.ask > 0)) return { ok: false, reason: 'Entropy 盘口为空（该市场暂无流动性）' };
  if (!a || !(a.buy > 0) || !(a.sell > 0)) return { ok: false, reason: 'Arcus 没有可成交报价' };
  const mid = e.mid,
    gapBuy = a.buy / mid - 1,
    gapSell = a.sell / mid - 1;
  if (Math.abs(gapBuy) > rules.priceTolerance || Math.abs(gapSell) > rules.priceTolerance)
    return {
      ok: false,
      reason: `Arcus 报价偏离 Entropy ${bp(Math.abs(gapBuy) > Math.abs(gapSell) ? gapBuy : gapSell)}，超过 ${(rules.priceTolerance * 100).toFixed(0)}%：可能是代币份额倍数不同或 Arcus 流动性不足，不参与`,
      gapBuy,
      gapSell,
    };
  // entering now and leaving now, with no price change: Arcus buy→sell spread + Entropy bid/ask spread + two Entropy taker fees
  const entryGap = (e.bid - a.buy) / mid, // > 0: the perp sells for more than the spot costs
    exitGap = (a.sell - e.ask) / mid, // > 0: the spot sells for more than buying back the perp
    roundTrip = -(entryGap + exitGap) + 2 * rules.entropyTaker,
    carryRate = stats.avg24h === null || stats.avg7d === null ? null : Math.min(stats.avg24h, stats.avg7d),
    carry = carryRate === null ? null : carryRate * rules.holdHours,
    expected = carry === null ? null : carry - roundTrip,
    spreadEdge = entryGap - rules.entropyTaker;
  return { ok: true, mid, entryGap, exitGap, roundTrip, carryRate, carry, expected, spreadEdge, gapBuy, gapSell };
}

/* ---------- account ---------- */
const pairValue = (rules, p, s) => {
  const spot = p.qty * s.arcusSell,
    perp = p.margin + p.qty * (p.perpPx - s.entropyAsk) - p.qty * s.entropyAsk * rules.entropyTaker;
  return { spot, perp, total: spot + perp };
};
function portfolioEquity(state) {
  return state.cash + Object.values(state.positions).reduce((sum, p) => sum + pairValue(state.rules, p, state.symbols[p.symbol].last).total, 0);
}
const deployed = state => Object.values(state.positions).reduce((sum, p) => sum + p.spotCost + p.margin, 0);
function day(state, now) {
  const d = utcDate(now);
  return (state.days[d] ||= { funding: 0, opened: 0, closed: 0, realized: 0 });
}
function addEvent(state, events, now, symbol, type, msg) {
  const e = { t: now, symbol, type, msg };
  state.events.unshift(e);
  if (state.events.length > 1000) state.events.length = 1000;
  events.push(e);
}

function openPair(state, events, symbol, s, ev, kind, now) {
  const r = state.rules,
    q = s.last,
    qty = r.pairNotional / q.arcusBuy,
    margin = (qty * q.entropyBid) / r.perpLeverage,
    entryFee = qty * q.entropyBid * r.entropyTaker,
    st = s.stats;
  const why = [
    kind === 'carry'
      ? `资金费套利：过去 24h 平均费率 ${(st.avg24h * 1e4).toFixed(3)} bp/小时、7 天 ${(st.avg7d * 1e4).toFixed(3)} bp/小时（年化约 ${(annual(ev.carryRate) * 100).toFixed(1)}%），空单每小时收取`
      : `价差套利：Entropy 买一 ${q.entropyBid.toFixed(3)} 比 Arcus 含费买入价 ${q.arcusBuy.toFixed(3)} 高 ${bp(ev.entryGap)}，扣 Entropy 手续费后仍有 ${bp(ev.spreadEdge)}`,
    `按持有 ${r.holdHours / 24} 天估算资金费收入 ${bp(ev.carry ?? 0)}，现在开平一个来回的成本 ${bp(ev.roundTrip)}（两边买卖价差 + Entropy 手续费 ${(r.entropyTaker * 1e4).toFixed(1)} bp × 2），预期净收益 ${bp(ev.expected ?? ev.spreadEdge)}`,
    `过去 30 天：一直持有空单累计收到资金费 ${bp(st.sum30d)}，正费率小时占比 ${((st.positiveShare ?? 0) * 100).toFixed(0)}%`,
    `Arcus 买入 ${qty.toFixed(4)} 股代币 @ ${q.arcusBuy.toFixed(3)}（含 Arcus 协议费 ${q.arcusFeeBps ?? 5} bp 和 gas），花费 ${usd(r.pairNotional)}`,
    `Entropy 同时做空 ${qty.toFixed(4)} 股 @ ${q.entropyBid.toFixed(3)}，${r.perpLeverage}x 保证金 ${usd(margin)}，手续费 ${usd(entryFee)}`,
    `两条腿数量相同，股价涨跌互相抵消；风险在于资金费转负、两边价差扩大，以及股价大涨时空单需要补保证金`,
  ];
  state.cash -= r.pairNotional + margin + entryFee;
  state.positions[symbol] = {
    symbol,
    kind,
    qty,
    spotPx: q.arcusBuy,
    perpPx: q.entropyBid,
    spotCost: r.pairNotional,
    margin,
    fees: entryFee,
    funding: 0,
    topUps: 0,
    entryTime: now,
    lastFundingTime: now,
    expected: ev.expected ?? ev.spreadEdge,
    why,
  };
  day(state, now).opened++;
  addEvent(state, events, now, symbol, 'OPEN', `开仓（${kind === 'carry' ? '资金费' : '价差'}）：Arcus 买 ${qty.toFixed(4)} @ ${q.arcusBuy.toFixed(3)} / Entropy 空 @ ${q.entropyBid.toFixed(3)} · 预期 ${bp(ev.expected ?? ev.spreadEdge)}`);
}

function closePair(state, events, symbol, reason, label, now) {
  const r = state.rules,
    p = state.positions[symbol],
    q = state.symbols[symbol].last,
    v = pairValue(r, p, q),
    exitFee = p.qty * q.entropyAsk * r.entropyTaker;
  state.cash += v.total;
  // p.margin already includes any reserve top-ups, and v.perp returns them, so this is the pair's whole result
  const realized = v.total + p.funding - (p.spotCost + p.margin + p.fees),
    priceLeg = p.qty * (q.arcusSell - p.spotPx) + p.qty * (p.perpPx - q.entropyAsk);
  const trade = {
    symbol,
    kind: p.kind,
    qty: p.qty,
    entryTime: p.entryTime,
    exitTime: now,
    spotIn: p.spotPx,
    spotOut: q.arcusSell,
    perpIn: p.perpPx,
    perpOut: q.entropyAsk,
    priceLeg,
    funding: p.funding,
    fees: p.fees + exitFee,
    pnl: realized,
    ret: realized / (p.spotCost + p.margin),
    reason,
    why: p.why,
  };
  state.trades.unshift(trade);
  delete state.positions[symbol];
  const d = day(state, now);
  d.closed++;
  d.realized += realized;
  const s = state.symbols[symbol];
  s.trades = (s.trades || 0) + 1;
  s.realized = (s.realized || 0) + realized;
  addEvent(state, events, now, symbol, 'CLOSE', `平仓（${label}）：价格两腿 ${usd(priceLeg)} · 资金费 ${usd(p.funding)} · 手续费 ${usd(trade.fees)} · 净 ${usd(realized)}`);
}

// Funding settlements since the last one we paid out. Hyperliquid funding: positive rate → longs pay shorts.
function accrueFunding(state, events, p, history, now) {
  const q = state.symbols[p.symbol].last;
  for (const f of history) {
    if (f.t <= p.lastFundingTime || f.t <= p.entryTime || f.t > now) continue;
    const amount = f.rate * p.qty * (q.entropyOracle || q.entropyMid);
    p.funding += amount;
    state.cash += amount;
    day(state, f.t).funding += amount;
    p.lastFundingTime = f.t;
  }
}

/* ---------- one minute ---------- */
function step(state, snapshot, now) {
  const r = state.rules,
    events = [];
  for (const [symbol, m] of Object.entries(snapshot)) {
    const s = (state.symbols[symbol] ||= { last: null, stats: null, signal: null, history: [], trades: 0, realized: 0 });
    s.stats = fundingStats(m.funding || [], now);
    s.fundingNow = m.entropy?.funding ?? null;
    const ev = evaluate(r, m, s.stats);
    s.eval = ev;
    s.error = ev.ok ? null : ev.reason;
    if (ev.ok)
      s.last = {
        t: now,
        entropyBid: m.entropy.bid,
        entropyAsk: m.entropy.ask,
        entropyMid: m.entropy.mid,
        entropyOracle: m.entropy.oracle,
        arcusBuy: m.arcus.buy,
        arcusSell: m.arcus.sell,
        arcusRef: m.arcus.ref,
        arcusFeeBps: m.arcus.feeBps,
      };
    // compact 15-minute history of the gap and cost, for the chart
    if (ev.ok) {
      const point = [now, +(((m.arcus.buy + m.arcus.sell) / 2 / m.entropy.mid - 1) * 1e4).toFixed(2), +(ev.roundTrip * 1e4).toFixed(2), m.entropy.funding ?? null],
        lastPoint = s.history.at(-1);
      if (lastPoint && now - lastPoint[0] < HISTORY_EVERY) s.history[s.history.length - 1] = [lastPoint[0], ...point.slice(1)];
      else s.history.push(point);
      while (s.history.length && s.history[0][0] < now - HISTORY_SPAN) s.history.shift();
    }
  }

  // 1. held pairs: funding, margin, exits
  for (const p of Object.values(state.positions)) {
    const m = snapshot[p.symbol],
      s = state.symbols[p.symbol];
    accrueFunding(state, events, p, m?.funding || [], now);
    if (!s.eval?.ok) continue; // no fresh two-sided prices: hold, decide on the next good snapshot
    const q = s.last,
      loss = p.qty * (q.entropyAsk - p.perpPx);
    if (loss > p.margin * r.marginStop && state.cash < p.margin * 0.5) {
      closePair(state, events, p.symbol, 'margin', '保证金不足', now);
      continue;
    }
    if (loss > p.margin * r.marginTopUp) {
      const add = Math.min(state.cash, p.margin * 0.5);
      if (add > 0) {
        state.cash -= add;
        p.margin += add;
        p.topUps += add;
        addEvent(state, events, now, p.symbol, 'MARGIN', `股价上涨，空单浮亏 ${usd(loss)}，从备用金补 ${usd(add)} 保证金（实盘需要把资金从 Robinhood Chain 转到 Hyperliquid）`);
      }
    }
    const v = pairValue(r, p, q),
      closeNow = v.total + p.funding - p.spotCost - p.margin - p.fees,
      ret = closeNow / (p.spotCost + p.margin),
      st = s.stats,
      held = now - p.entryTime;
    // a spread pair is done once the gap has closed; a carry pair keeps collecting funding and only takes an early
    // profit when prices hand it twice what the whole holding period was expected to earn
    if (ret >= Math.max(p.kind === 'carry' ? 2 * p.expected : p.expected, r.minEdge)) closePair(state, events, p.symbol, 'target', `达到${p.kind === 'carry' ? '两倍' : ''}预期收益 ${bp(ret)}`, now);
    else if (p.kind === 'carry' && st.avg24h !== null && st.avg24h < 0) closePair(state, events, p.symbol, 'funding', `24h 平均资金费转负 ${(st.avg24h * 1e4).toFixed(3)} bp/小时`, now);
    else if (p.kind === 'spread' && held > DAY && !(st.avg24h > 0)) closePair(state, events, p.symbol, 'funding', '价差未收敛且资金费不为正', now);
    else if (held > r.maxHoldDays * DAY) closePair(state, events, p.symbol, 'time', `持有满 ${r.maxHoldDays} 天`, now);
  }

  // 2. new pairs, best expected edge first
  const candidates = [];
  for (const [symbol, s] of Object.entries(state.symbols)) {
    const ev = s.eval;
    if (!ev?.ok) {
      s.signal = { type: 'NODATA', detail: ev?.reason || '无数据' };
      continue;
    }
    const st = s.stats,
      carryOk = ev.expected !== null && ev.expected >= r.minEdge && st.avg24h > 0 && st.avg7d > 0 && (s.fundingNow ?? 0) > 0,
      spreadOk = ev.spreadEdge >= r.spreadEdge;
    if (state.positions[symbol]) {
      s.signal = { type: 'HOLD', detail: `持有中 · 当前预期 ${bp(ev.expected ?? 0)}` };
      continue;
    }
    if (!carryOk && !spreadOk) {
      const why =
        ev.expected === null
          ? '资金费历史不足'
          : !(st.avg24h > 0 && st.avg7d > 0)
            ? `资金费不稳定（24h ${(st.avg24h * 1e4).toFixed(3)} / 7d ${(st.avg7d * 1e4).toFixed(3)} bp/小时）`
            : `${r.holdHours / 24} 天资金费 ${bp(ev.carry)} 不够覆盖来回成本 ${bp(ev.roundTrip)}，还差 ${((r.minEdge - ev.expected) * 1e4).toFixed(1)} bp`;
      s.signal = { type: 'WAIT', detail: why };
      continue;
    }
    candidates.push({ symbol, s, ev, kind: spreadOk ? 'spread' : 'carry', score: Math.max(ev.expected ?? -1, ev.spreadEdge) });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    const need = r.pairNotional * (1 + 1 / r.perpLeverage) * 1.01,
      reserve = r.pairNotional / r.perpLeverage; // keep one pair's margin in cash for top-ups
    let block = null;
    if (state.paused) block = `已暂停：${state.pauseReason || ''}`;
    else if (Object.keys(state.positions).length >= r.maxPairs) block = `已有 ${r.maxPairs} 对持仓（上限）`;
    else if (state.cash - need < reserve) block = '可用资金不足（保留一对的保证金作备用）';
    if (block) {
      c.s.signal = { type: 'BLOCK', detail: `有机会（预期 ${bp(c.score)}）但 ${block}` };
      continue;
    }
    openPair(state, events, c.symbol, c.s, c.ev, c.kind, now);
    c.s.signal = { type: 'OPEN', detail: `刚开仓 · 预期 ${bp(c.score)}` };
  }

  recordEquity(state, now);
  return events;
}

function recordEquity(state, now) {
  const eq = portfolioEquity(state);
  state.peak = Math.max(state.peak, eq);
  const point = { t: now, eq, deployed: deployed(state) },
    last = state.equity.at(-1);
  if (last && now - last.t < EQUITY_EVERY && utcDate(last.t) === utcDate(now)) state.equity[state.equity.length - 1] = { ...point, t: last.t };
  else state.equity.push(point);
  if (state.equity.length > MAX_EQUITY_POINTS) state.equity.splice(0, state.equity.length - MAX_EQUITY_POINTS);
}

function flattenAll(state, now) {
  const events = [];
  for (const symbol of Object.keys(state.positions)) if (state.symbols[symbol]?.last) closePair(state, events, symbol, 'manual', '手动平仓', now);
  recordEquity(state, now);
  return events;
}

function summary(state) {
  const eq = portfolioEquity(state),
    trades = state.trades,
    open = Object.values(state.positions);
  let peak = state.capital,
    maxDd = 0;
  for (const p of state.equity) {
    peak = Math.max(peak, p.eq);
    maxDd = Math.max(maxDd, (1 - p.eq / peak) * 100);
  }
  return {
    equity: eq,
    pnl: eq - state.capital,
    returnPct: (eq / state.capital - 1) * 100,
    maxDrawdown: maxDd,
    open: open.length,
    deployed: deployed(state),
    fundingTotal: trades.reduce((s, t) => s + t.funding, 0) + open.reduce((s, p) => s + p.funding, 0),
    fundingOpen: open.reduce((s, p) => s + p.funding, 0),
    trades: trades.length,
    wins: trades.filter(t => t.pnl > 0).length,
    winRate: trades.length ? (trades.filter(t => t.pnl > 0).length / trades.length) * 100 : 0,
    fees: trades.reduce((s, t) => s + t.fees, 0) + open.reduce((s, p) => s + p.fees, 0),
  };
}

function dailyReport(state) {
  const byDay = new Map();
  for (const p of state.equity) {
    const d = utcDate(p.t),
      row = byDay.get(d) || { date: d, open: p.eq, close: p.eq };
    row.close = p.eq;
    byDay.set(d, row);
  }
  let prevClose = state.capital;
  return [...byDay.values()]
    .map(row => {
      const extra = state.days[row.date] || { funding: 0, opened: 0, closed: 0, realized: 0 },
        out = { ...row, open: prevClose, pnl: row.close - prevClose, ret: (row.close / prevClose - 1) * 100, ...extra };
      prevClose = row.close;
      return out;
    })
    .reverse();
}

module.exports = { RULES, createState, fundingStats, evaluate, step, flattenAll, summary, dailyReport, portfolioEquity, pairValue };
