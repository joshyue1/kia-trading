// Backtest engine + parameter-sensitivity heatmap.
// Everything is computed in the browser from Binance klines (relayed through /bapi) and Binance OI history.

const BACKTEST_BARS = 1500;
const HEAT_BB = [10, 14, 18, 20, 24, 28, 32, 36, 40];
const HEAT_VOL = [0.8, 0.9, 1.0, 1.05, 1.1, 1.2, 1.3, 1.45, 1.6];
const HEAT_METRICS = {
  returnPct: { label: '净收益 %', format: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`, diverging: true },
  sharpe: { label: '夏普比率', format: v => v.toFixed(2), diverging: true },
  maxDrawdown: { label: '最大回撤 %', format: v => `-${v.toFixed(1)}`, diverging: false },
  trades: { label: '交易笔数', format: v => `${v}`, diverging: false },
};
const heat = {
  frame: null,
  metric: 'returnPct',
  selected: 'BTCUSDT',
  results: {},
  running: false,
  token: 0,
  cache: new Map(),
  timer: null,
};

/* ---------- data ---------- */
function parseKline(r) {
  return { t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], q: +r[7], n: +r[8], tb: +r[10] };
}
function aggregate45(rows) {
  const out = [];
  // Align to 45-minute boundaries so every aggregated bar is three complete 15m bars.
  let i = rows.findIndex(r => r.t % 27e5 === 0);
  for (i = Math.max(0, i); i + 2 < rows.length; i += 3) {
    const part = rows.slice(i, i + 3);
    out.push({
      t: part[0].t,
      o: part[0].o,
      h: Math.max(...part.map(x => x.h)),
      l: Math.min(...part.map(x => x.l)),
      c: part[2].c,
      v: part.reduce((s, x) => s + x.v, 0),
      q: part.reduce((s, x) => s + x.q, 0),
      n: part.reduce((s, x) => s + x.n, 0),
      tb: part.reduce((s, x) => s + x.tb, 0),
    });
  }
  return out;
}
// Binance returns at most 1000 klines per call; page backwards with endTime until `count` bars are collected.
async function fetchKlines(symbol, frame, count) {
  const interval = frame === '45m' ? '15m' : frame,
    need = frame === '45m' ? count * 3 + 3 : count;
  let rows = [],
    endTime = null;
  while (rows.length < need) {
    // Always ask for full 1000-bar pages: the relay only accepts a fixed set of limits so its cache stays effective.
    const limit = 1000;
    const page = await getJSON(
      `${API}/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${endTime ? `&endTime=${endTime}` : ''}`,
    );
    if (!page.length) break;
    rows = page.map(parseKline).concat(rows);
    if (page.length < limit) break;
    endTime = page[0][0] - 1;
  }
  return (frame === '45m' ? aggregate45(rows) : rows).slice(-count);
}
const OI_PERIOD = {
  '1s': '5m',
  '1m': '5m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '45m': '15m',
  '1h': '1h',
  '2h': '2h',
  '4h': '4h',
  '1d': '1d',
  '1w': '1d',
  '1M': '1d',
};
const FRAME_MS = {
  '1s': 1e3,
  '1m': 6e4,
  '5m': 3e5,
  '15m': 9e5,
  '30m': 18e5,
  '45m': 27e5,
  '1h': 36e5,
  '2h': 72e5,
  '4h': 144e5,
  '1d': 864e5,
  '1w': 6048e5,
  '1M': 2592e6,
};
function zScore(values, index, window) {
  const sample = values.slice(Math.max(0, index - window + 1), index + 1).filter(Number.isFinite);
  if (sample.length < 10) return null;
  const mean = sample.reduce((s, v) => s + v, 0) / sample.length;
  const sd = Math.sqrt(sample.reduce((s, v) => s + (v - mean) ** 2, 0) / sample.length);
  return sd ? (values[index] - mean) / sd : 0;
}
// Binance OI history (≈30 days) as [{t, oi, z}], z = 50-point rolling z-score of OI in coins.
async function fetchOIPoints(symbol, frame) {
  try {
    const rows = await getJSON(`${FDAPI}/openInterestHist?symbol=${symbol}&period=${OI_PERIOD[frame]}&limit=500`);
    const coins = rows.map(r => +r.sumOpenInterest);
    return rows.map((r, i) => ({ t: +r.timestamp, oi: coins[i], z: zScore(coins, i, 50) }));
  } catch {
    return [];
  }
}
function alignDerivatives(rows, points, frame) {
  const span = FRAME_MS[frame],
    oi = [],
    levZ = [];
  let j = -1;
  rows.forEach(row => {
    const barEnd = row.t + span;
    while (j + 1 < points.length && points[j + 1].t <= barEnd) j++;
    const p = j >= 0 && barEnd - points[j].t <= Math.max(span, 36e5) * 2 ? points[j] : null;
    oi.push(p ? p.oi : null);
    levZ.push(p ? p.z : null);
  });
  return { oiDelta: oi.map((v, i) => (i && v !== null && oi[i - 1] ? (v / oi[i - 1] - 1) * 100 : null)), levZ };
}

/* ---------- strategy ---------- */
function quantSeries(rows, params, oiPoints, frame) {
  const closes = rows.map(row => row.c),
    ema50 = ema(closes, 50),
    ema200 = ema(closes, 200);
  const atr = [],
    width = [],
    avgAtr = [],
    avgWidth = [],
    avgVolume = [],
    upper = [],
    lower = [];
  let atrSum = 0,
    widthSum = 0,
    volSum = 0;
  rows.forEach((row, i) => {
    const sample = closes.slice(Math.max(0, i - params.bbPeriod + 1), i + 1);
    const basis = sample.reduce((s, v) => s + v, 0) / sample.length;
    const std = Math.sqrt(sample.reduce((s, v) => s + (v - basis) ** 2, 0) / sample.length);
    const prev = i ? rows[i - 1].c : row.o,
      tr = Math.max(row.h - row.l, Math.abs(row.h - prev), Math.abs(row.l - prev));
    atr.push(i ? (atr[i - 1] * 13 + tr) / 14 : tr);
    upper.push(basis + params.bbStd * std);
    lower.push(basis - params.bbStd * std);
    width.push((upper[i] - lower[i]) / Math.max(basis, 1e-9));
    // rolling means (14 for ATR/width, 20 for volume)
    atrSum += atr[i] - (i >= 14 ? atr[i - 14] : 0);
    widthSum += width[i] - (i >= 14 ? width[i - 14] : 0);
    volSum += row.v - (i >= 20 ? rows[i - 20].v : 0);
    avgAtr.push(atrSum / Math.min(i + 1, 14));
    avgWidth.push(widthSum / Math.min(i + 1, 14));
    avgVolume.push(volSum / Math.min(i + 1, 20));
  });
  // Per-bar taker net flow from the kline's taker-buy quote volume: buy - sell = 2·takerBuy - total.
  const flow = rows.map(row => (Number.isFinite(row.tb) && Number.isFinite(row.q) ? 2 * row.tb - row.q : null));
  return {
    ema50,
    ema200,
    atr,
    width,
    avgAtr,
    avgWidth,
    avgVolume,
    upper,
    lower,
    flow,
    ...alignDerivatives(rows, oiPoints || [], frame),
  };
}
// Execution model. A signal is only known once its bar has closed, so it fills at the NEXT bar's open,
// paying the taker fee plus a slippage allowance that grows as liquidity thins out.
const FEE = 0.0005;
const SLIPPAGE = { BTCUSDT: 0.0002, ETHUSDT: 0.0002, BNBUSDT: 0.0004, SOLUSDT: 0.0004, XRPUSDT: 0.0004, TRXUSDT: 0.0004 };
const slippageFor = symbol => SLIPPAGE[symbol] ?? 0.0008; // SUI, NEAR, ZEC, HYPE, WLD and anything else
// Binance OI history is 5-minute at best; on these frames one OI value spans many bars, so the leverage
// gate would be meaningless and is switched off.
const COARSE_OI_FRAMES = new Set(['1s', '1m']);
const WARMUP_BARS = 200;
const WALK_FORWARD_SPLIT = 0.7; // first 70% picks parameters, last 30% is held out

// The enhanced strategy's rules for one closed bar, shared by the backtest and the paper bot (bot/engine.js),
// so a live decision is exactly what the backtest would have done on that bar. side = 1 long, -1 short (the short
// rules are the long rules mirrored: break the lower band below EMA200, EMA50 < EMA200, net taker selling).
function strategyEntry(row, series, i, params, enhanced, levGate, side = 1) {
  const breakout =
    side > 0 ? row.c > series.ema200[i] && row.h > series.upper[i] : row.c < series.ema200[i] && row.l < series.lower[i];
  if (!breakout) return { signal: false, failed: [] };
  const flow = series.flow[i],
    z = levGate ? series.levZ[i] : null;
  const checks = {
    trend:
      side > 0
        ? row.c > series.ema50[i] && series.ema50[i] > series.ema200[i]
        : row.c < series.ema50[i] && series.ema50[i] < series.ema200[i],
    vol:
      series.atr[i] >= series.avgAtr[i] * params.volExpansion ||
      series.width[i] >= series.avgWidth[i] * params.volExpansion,
    volume: row.v >= series.avgVolume[i] * 0.85,
    flow: flow === null || (side > 0 ? flow > 0 : flow < 0),
    lev: z === null || z <= params.levCap,
  };
  const failed = enhanced ? Object.keys(checks).filter(k => !checks[k]) : [];
  return { signal: true, failed };
}
// `extreme` = highest high (long) / lowest low (short) since entry, already including this bar.
// Returns the exit reason, or null to keep holding.
function strategyExit(row, series, i, params, enhanced, levGate, extreme, side = 1) {
  if (side > 0 ? row.c < series.ema200[i] && row.l < series.lower[i] : row.c > series.ema200[i] && row.h > series.upper[i])
    return 'band';
  if (!enhanced) return null;
  if (side > 0 ? row.c < series.ema50[i] : row.c > series.ema50[i]) return 'ema50';
  if (side > 0 ? row.c < extreme - params.trailAtr * series.atr[i] : row.c > extreme + params.trailAtr * series.atr[i])
    return 'trail';
  const z = levGate ? series.levZ[i] : null;
  if (z !== null && z > params.levCap + 0.55 && (side > 0 ? (series.flow[i] ?? 0) < 0 : (series.flow[i] ?? 0) > 0))
    return 'overheat';
  return null;
}

// options: { from, to } bar window to trade in (indicators still use all earlier bars), { slippage } per side.
function simulateStrategy(rows, series, enhanced, params, frame, options = {}) {
  const from = Math.max(WARMUP_BARS, params.bbPeriod + 15, options.from ?? 0),
    to = Math.min(rows.length, options.to ?? rows.length),
    slip = options.slippage ?? 0,
    levGate = !COARSE_OI_FRAMES.has(frame),
    curve = [],
    signals = Array(rows.length).fill(null);
  const reasons = { trend: 0, vol: 0, volume: 0, flow: 0, lev: 0 },
    tradeLog = [];
  let equity = 10000,
    position = 0,
    entryEquity = 0,
    entryIndex = 0,
    highest = 0,
    peak = 10000,
    maxDrawdown = 0,
    wins = 0,
    trades = 0,
    filtered = 0,
    pending = null; // 'BUY' | 'EXIT', decided at a close and filled at the next open
  const close = (i, price) => {
    equity = position * price * (1 - FEE);
    if (equity > entryEquity) wins++;
    tradeLog.push({ entry: entryIndex, exit: i, ret: (equity / entryEquity - 1) * 100 });
    position = 0;
    trades++;
  };
  rows.forEach((row, i) => {
    if (i >= from && i < to) {
      if (pending === 'BUY') {
        entryEquity = equity;
        entryIndex = i;
        position = (equity * (1 - FEE)) / (row.o * (1 + slip));
        highest = row.h;
      } else if (pending === 'EXIT') close(i, row.o * (1 - slip));
      pending = null;
      // A signal on the window's last bar could never be filled inside the window.
      if (i < to - 1) {
        if (!position) {
          const entry = strategyEntry(row, series, i, params, enhanced, levGate);
          if (entry.signal && !entry.failed.length) {
            pending = 'BUY';
            signals[i] = 'BUY';
          } else if (entry.signal) {
            filtered++;
            entry.failed.forEach(k => reasons[k]++);
            signals[i] = 'FILTER';
          }
        } else {
          highest = Math.max(highest, row.h);
          if (strategyExit(row, series, i, params, enhanced, levGate, highest)) {
            pending = 'EXIT';
            signals[i] = 'EXIT';
          }
        }
      } else if (position) close(i, row.c * (1 - slip)); // mark-to-market exit at the window's end
    }
    const marked = position ? position * row.c : equity;
    if (i >= from && i < to) {
      peak = Math.max(peak, marked);
      maxDrawdown = Math.max(maxDrawdown, ((peak - marked) / peak) * 100);
    }
    curve.push(marked);
  });
  const returns = curve
    .slice(from, to)
    .map((v, i, a) => (i ? v / a[i - 1] - 1 : 0))
    .slice(1);
  const mean = returns.reduce((s, v) => s + v, 0) / Math.max(1, returns.length);
  const sd = Math.sqrt(returns.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, returns.length));
  return {
    returnPct: (equity / 10000 - 1) * 100,
    maxDrawdown,
    winRate: trades ? (wins / trades) * 100 : 0,
    trades,
    filtered,
    reasons,
    tradeLog,
    sharpe: sd ? (mean / sd) * Math.sqrt(periodsPerYear(frame)) : 0,
    curve,
    signals,
    benchmark: buyAndHold(rows, from, to, slip),
    from,
    to,
    levGate,
  };
}

// Same window, same costs: buy at the first bar's open, sell at the last bar's close.
function buyAndHold(rows, from, to, slip = 0) {
  if (to - from < 2) return { returnPct: 0, maxDrawdown: 0 };
  const units = (10000 * (1 - FEE)) / (rows[from].o * (1 + slip));
  let peak = 10000,
    maxDrawdown = 0;
  for (let i = from; i < to; i++) {
    const marked = units * rows[i].c;
    peak = Math.max(peak, marked);
    maxDrawdown = Math.max(maxDrawdown, ((peak - marked) / peak) * 100);
  }
  const final = units * rows[to - 1].c * (1 - slip) * (1 - FEE);
  return { returnPct: (final / 10000 - 1) * 100, maxDrawdown };
}

/* ---------- sensitivity heatmap (walk-forward) ---------- */
function nearestIndex(list, value) {
  return list.reduce((best, v, i) => (Math.abs(v - value) < Math.abs(list[best] - value) ? i : best), 0);
}
// The grid is scanned on the in-sample part only. The best in-sample cell and the current parameters are then
// replayed on the held-out tail, which is the honest estimate of how a parameter choice would have done.
function gridFor(rows, oiPoints, frame, symbol, params = state.quantParams) {
  const p = params,
    slippage = slippageFor(symbol),
    split = WARMUP_BARS + Math.floor((rows.length - WARMUP_BARS) * WALK_FORWARD_SPLIT),
    inSample = { to: split, slippage },
    outSample = { from: split, slippage },
    seriesByBb = new Map();
  const seriesFor = bbPeriod => {
    if (!seriesByBb.has(bbPeriod)) seriesByBb.set(bbPeriod, quantSeries(rows, { ...p, bbPeriod }, oiPoints, frame));
    return seriesByBb.get(bbPeriod);
  };
  const grid = HEAT_BB.map(bbPeriod =>
    HEAT_VOL.map(volExpansion => {
      const r = simulateStrategy(rows, seriesFor(bbPeriod), true, { ...p, bbPeriod, volExpansion }, frame, inSample);
      return { returnPct: r.returnPct, sharpe: r.sharpe, maxDrawdown: r.maxDrawdown, trades: r.trades };
    }),
  );
  // Best in-sample cell, preferring cells with enough trades to mean anything.
  let best = null;
  grid.forEach((row, r) =>
    row.forEach((cell, c) => {
      const score = (cell.trades >= 3 ? 1e6 : 0) + cell.returnPct;
      if (!best || score > best.score) best = { r, c, score, cell };
    }),
  );
  const bestParams = { ...p, bbPeriod: HEAT_BB[best.r], volExpansion: HEAT_VOL[best.c] };
  const currentSeries = quantSeries(rows, p, oiPoints, frame);
  const current = simulateStrategy(rows, currentSeries, true, p, frame, inSample);
  const currentOos = simulateStrategy(rows, currentSeries, true, p, frame, outSample);
  const bestOos = simulateStrategy(rows, seriesFor(bestParams.bbPeriod), true, bestParams, frame, outSample);
  return {
    grid,
    current,
    currentOos,
    best: { bbPeriod: bestParams.bbPeriod, volExpansion: bestParams.volExpansion, inSample: best.cell, oos: bestOos },
    bars: rows.length,
    inBars: split - WARMUP_BARS,
    outBars: rows.length - split,
  };
}
function robustness(result, params = state.quantParams) {
  const cells = result.grid.flat(),
    rets = cells.map(c => c.returnPct).sort((a, b) => a - b);
  const median = rets[Math.floor(rets.length / 2)],
    posShare = cells.filter(c => c.returnPct > 0).length / cells.length;
  const r0 = nearestIndex(HEAT_BB, params.bbPeriod),
    c0 = nearestIndex(HEAT_VOL, params.volExpansion);
  const hood = [];
  for (let r = r0 - 1; r <= r0 + 1; r++)
    for (let c = c0 - 1; c <= c0 + 1; c++) if (result.grid[r]?.[c]) hood.push(result.grid[r][c].returnPct);
  const hoodMean = hood.reduce((s, v) => s + v, 0) / hood.length,
    cur = result.current,
    oos = result.currentOos;
  let verdict = ['一般', 'neutral'];
  if (cur.trades < 3) verdict = ['样本不足', 'muted'];
  else if (posShare >= 0.6 && hoodMean > 0) verdict = ['稳健', 'good'];
  // only judge a 'lone peak' when the current cell earns something meaningful
  else if (cur.returnPct >= 2 && (posShare < 0.4 || hoodMean < cur.returnPct * 0.4))
    verdict = ['孤峰 · 过拟合风险', 'risk'];
  else if (posShare < 0.3) verdict = ['无优势', 'bad'];
  // A smooth in-sample surface means little if the held-out tail loses money or trails simply holding.
  if (verdict[1] === 'good' && oos && oos.trades >= 1 && oos.returnPct < Math.min(0, oos.benchmark.returnPct))
    verdict = ['样本外失效', 'risk'];
  return { median, posShare, hoodMean, verdict };
}
function heatColor(value, maxAbs, diverging) {
  // Diverging: gray midpoint (#383838) to blue (#338ced) for good, red (#eb6263) for bad.
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const gray = [56, 56, 56],
    blue = [51, 140, 237],
    red = [235, 98, 99];
  const t = Math.min(1, Math.abs(value) / (maxAbs || 1));
  const rgb = diverging ? mix(gray, value >= 0 ? blue : red, t) : mix(gray, blue, t);
  return `rgb(${rgb.join(',')})`;
}
function renderHeatmap() {
  const metric = HEAT_METRICS[heat.metric],
    result = heat.results[heat.selected];
  $('heatAssets').innerHTML = allSymbols
    .map(
      s =>
        `<button class="${s === heat.selected ? 'active' : ''}" data-symbol="${s}">${s.replace('USDT', '')}</button>`,
    )
    .join('');
  document.querySelectorAll('#heatAssets button').forEach(
    b =>
      (b.onclick = () => {
        heat.selected = b.dataset.symbol;
        renderHeatmap();
      }),
  );
  $('heatFrame').textContent = result
    ? `${heat.frame || state.frame} · 前 70%（${result.inBars} 根）样本内扫描 · 后 30%（${result.outBars} 根）留作样本外验证`
    : `${heat.frame || state.frame} · 每个标的 ${BACKTEST_BARS} 根 Binance K 线 · 增强策略`;
  renderWalkForward(result);
  if (!result) {
    $('heatGrid').innerHTML = `<div class="heat-empty">${heat.running ? '正在计算…' : '等待数据'}</div>`;
  } else {
    const values = result.grid.flat().map(c => c[heat.metric]),
      maxAbs = Math.max(...values.map(Math.abs), 1e-9);
    const r0 = nearestIndex(HEAT_BB, state.quantParams.bbPeriod),
      c0 = nearestIndex(HEAT_VOL, state.quantParams.volExpansion);
    let html = `<div class="heat-corner">BB↓ / 波动→</div>${HEAT_VOL.map(v => `<div class="heat-axis">${v.toFixed(2)}x</div>`).join('')}`;
    result.grid.forEach((row, r) => {
      html += `<div class="heat-axis">${HEAT_BB[r]}</div>`;
      row.forEach((cell, c) => {
        const v = cell[heat.metric];
        // drawdown: lower is better, so invert its intensity
        const bg =
          heat.metric === 'maxDrawdown' ? heatColor(maxAbs - v, maxAbs, false) : heatColor(v, maxAbs, metric.diverging);
        html += `<button class="heat-cell${r === r0 && c === c0 ? ' current' : ''}" style="background:${bg}" data-r="${r}" data-c="${c}" aria-label="BB ${HEAT_BB[r]} 波动 ${HEAT_VOL[c]}x ${metric.label} ${metric.format(v)}">${metric.format(v)}</button>`;
      });
    });
    $('heatGrid').innerHTML = html;
    const tip = $('heatTip');
    document.querySelectorAll('.heat-cell').forEach(cell => {
      const d = result.grid[cell.dataset.r][cell.dataset.c];
      cell.onmouseenter = () => {
        tip.hidden = false;
        tip.innerHTML = `<b>BB ${HEAT_BB[cell.dataset.r]} · 波动扩张 ${HEAT_VOL[cell.dataset.c].toFixed(2)}x</b><span>净收益 ${HEAT_METRICS.returnPct.format(d.returnPct)}%</span><span>夏普 ${d.sharpe.toFixed(2)}</span><span>最大回撤 -${d.maxDrawdown.toFixed(1)}%</span><span>交易 ${d.trades} 笔</span><small>点击套用这组参数</small>`;
        const box = cell.getBoundingClientRect(),
          host = $('heatGrid').getBoundingClientRect();
        tip.style.left = `${box.left - host.left + box.width + 6}px`;
        tip.style.top = `${box.top - host.top}px`;
      };
      cell.onmouseleave = () => {
        tip.hidden = true;
      };
      cell.onclick = () => {
        const touchOnly = matchMedia('(hover: none)').matches,
          key = `${cell.dataset.r}:${cell.dataset.c}`;
        if (touchOnly && heat.tapped !== key) {
          heat.tapped = key;
          cell.onmouseenter();
          tip.querySelector('small').textContent = '再点一次套用这组参数';
          return;
        }
        heat.tapped = null;
        tip.hidden = true;
        applyHeatParams(HEAT_BB[cell.dataset.r], HEAT_VOL[cell.dataset.c]);
      };
    });
  }
  // cross-asset robustness table
  $('heatSummary').innerHTML = allSymbols
    .map(s => {
      const res = heat.results[s];
      if (!res)
        return `<tr data-symbol="${s}"><td>${s.replace('USDT', '')}</td><td colspan="6" class="muted">${heat.running ? '计算中…' : '--'}</td></tr>`;
      const rb = robustness(res),
        cur = res.current,
        oos = res.currentOos;
      return `<tr data-symbol="${s}" class="${s === heat.selected ? 'active' : ''}"><td>${s.replace('USDT', '')}</td><td>${heatPct(cur.returnPct)} <small>${cur.trades} 笔</small></td><td>${heatPct(rb.median)}</td><td>${heatPct(rb.hoodMean)}</td><td>${Math.round(rb.posShare * 100)}%</td><td>${heatPct(oos.returnPct)} <small>持有 ${heatPct(oos.benchmark.returnPct)}</small></td><td><span class="verdict ${rb.verdict[1]}">${rb.verdict[0]}</span></td></tr>`;
    })
    .join('');
  document.querySelectorAll('#heatSummary tr[data-symbol]').forEach(
    tr =>
      (tr.onclick = () => {
        heat.selected = tr.dataset.symbol;
        renderHeatmap();
      }),
  );
}
const heatPct = v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
// One line that answers "would picking the best-looking cell have worked?" for the selected asset.
function renderWalkForward(result) {
  const box = $('heatWalk');
  if (!box) return;
  if (!result) {
    box.textContent = '';
    return;
  }
  const b = result.best,
    tone = v => (v >= 0 ? 'good' : 'bad');
  box.innerHTML =
    `<b>Walk-forward</b>` +
    `<span>样本内最优 BB ${b.bbPeriod} · ${b.volExpansion.toFixed(2)}x：样本内 ${heatPct(b.inSample.returnPct)}` +
    ` → 样本外 <em class="${tone(b.oos.returnPct)}">${heatPct(b.oos.returnPct)}</em>（${b.oos.trades} 笔）</span>` +
    `<span>当前参数样本外 <em class="${tone(result.currentOos.returnPct)}">${heatPct(result.currentOos.returnPct)}</em>` +
    ` · 同期持有 ${heatPct(result.currentOos.benchmark.returnPct)}</span>`;
}
function applyHeatParams(bbPeriod, volExpansion) {
  [
    ['bbPeriodInput', bbPeriod],
    ['volExpansionInput', volExpansion],
  ].forEach(([id, value]) => {
    const input = $(id);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  });
}
async function runHeatmap() {
  const token = ++heat.token,
    frame = state.frame;
  heat.running = true;
  heat.frame = frame;
  heat.results = {};
  $('heatStatus').textContent = `计算中 0/${allSymbols.length}`;
  renderHeatmap();
  let done = 0;
  const order = [heat.selected, ...allSymbols.filter(s => s !== heat.selected)];
  // Fetch every asset at once so the requests share batched round trips; compute one asset at a time.
  const loads = Object.fromEntries(
    order.map(symbol => {
      const key = `${symbol}:${frame}`,
        cached = heat.cache.get(key);
      if (cached && Date.now() - cached.at <= 300000) return [symbol, Promise.resolve(cached)];
      return [
        symbol,
        Promise.all([fetchKlines(symbol, frame, BACKTEST_BARS), fetchOIPoints(symbol, frame)]).then(
          ([rows, oiPoints]) => {
            const data = { rows, oiPoints, at: Date.now() };
            heat.cache.set(key, data);
            return data;
          },
        ),
      ];
    }),
  );
  for (const symbol of order) {
    try {
      const data = await loads[symbol];
      if (token !== heat.token) return;
      // Walk-forward needs enough bars after warm-up for both an in-sample and an out-of-sample stretch.
      if (data.rows.length >= 400) heat.results[symbol] = gridFor(data.rows, data.oiPoints, frame, symbol);
    } catch (error) {
      console.warn('heatmap data unavailable', symbol, error);
    }
    if (token !== heat.token) return;
    $('heatStatus').textContent = `计算中 ${++done}/${allSymbols.length}`;
    renderHeatmap();
    await new Promise(r => setTimeout(r, 0)); // keep the page responsive between assets
  }
  heat.running = false;
  $('heatStatus').textContent = `已更新 ${new Date().toLocaleTimeString()}`;
  renderHeatmap();
}
// Recompute (from cached klines) shortly after the user stops changing parameters or the frame.
function scheduleHeatmap(delay = 800) {
  clearTimeout(heat.timer);
  heat.timer = setTimeout(runHeatmap, delay);
}
function initHeatmap() {
  $('heatMetric').innerHTML = Object.entries(HEAT_METRICS)
    .map(([k, m]) => `<option value="${k}">${m.label}</option>`)
    .join('');
  $('heatMetric').onchange = e => {
    heat.metric = e.target.value;
    renderHeatmap();
  };
  $('heatRefresh').onclick = () => {
    heat.cache.clear();
    runHeatmap();
  };
  renderHeatmap();
}

// Lets `node --test` load the pure strategy functions; ignored in the browser.
if (typeof module !== 'undefined')
  module.exports = { strategyEntry, strategyExit, parseKline, aggregate45, zScore, alignDerivatives, quantSeries, simulateStrategy, buyAndHold, gridFor, robustness, slippageFor, HEAT_BB, HEAT_VOL, FRAME_MS, OI_PERIOD, FEE, BACKTEST_BARS };
