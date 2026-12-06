// BTC cycle valuation: past cycle tops/bottoms located from price, then MVRV + CVDD turned into a 0-100
// valuation score, with 30-day volatility describing the market phase. Data: /api/cycle (daily, since 2010).
//
// Everything here is a pure function of the daily series except the render* functions at the bottom, so the
// maths can be unit-tested under Node.

const CYCLE_DAY_MS = 86400000;
const VOL_WINDOW = 30; // days of log returns in the realised-volatility estimate
const VOL_LOOKBACK = 1460; // volatility percentile is measured against the previous four years only
const TOP_DRAWDOWN = 0.75; // a top is confirmed once price falls 75% below it
const BOTTOM_RALLY = 3; // a bottom is confirmed once price triples off it

// Piecewise-linear anchors. MVRV anchors: every cycle bottom printed 0.56-0.88, the last two tops 2.85 and 2.29.
// Price / CVDD anchors (log-interpolated): bottoms sat at 2.6-3.7x this source's CVDD, the last two tops at 18x and 10.7x.
const MVRV_ANCHORS = [
  [0.5, 0],
  [1.0, 20],
  [1.5, 40],
  [2.2, 65],
  [2.8, 85],
  [4.0, 100],
];
const CVDD_ANCHORS = [
  [2.5, 0],
  [3.7, 15],
  [6, 40],
  [10, 80],
  [14, 92],
  [30, 100],
];
const CVDD_BOTTOM_BAND = [2.6, 3.7];

const CYCLE_ZONES = [
  { max: 15, key: 'deep-value', name: '极度低估', short: '历史大底区', action: '分批重仓买入' },
  { max: 35, key: 'value', name: '低估', short: '偏底部', action: '逐步建仓 / 加大定投' },
  { max: 65, key: 'fair', name: '合理', short: '周期中段', action: '持有，正常定投' },
  { max: 85, key: 'rich', name: '高估', short: '偏顶部', action: '停止加仓，分批止盈' },
  { max: 101, key: 'bubble', name: '极度高估', short: '历史顶部区', action: '大幅减仓' },
];
const cycleZone = score => CYCLE_ZONES.find(z => score < z.max) || CYCLE_ZONES.at(-1);

function interpolate(x, anchors, log = false) {
  if (!Number.isFinite(x) || x <= 0) return null;
  const f = log ? Math.log : v => v;
  if (x <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i++) {
    const [x1, y1] = anchors[i];
    if (x <= x1) {
      const [x0, y0] = anchors[i - 1];
      return y0 + ((f(x) - f(x0)) / (f(x1) - f(x0))) * (y1 - y0);
    }
  }
  return anchors.at(-1)[1];
}
const mvrvScore = mvrv => interpolate(mvrv, MVRV_ANCHORS);
const cvddScore = ratio => interpolate(ratio, CVDD_ANCHORS, true);
// Average of the two valuation views; falls back to MVRV alone where CVDD is missing (before late 2010).
function valuationScore(mvrv, ratio) {
  const a = mvrvScore(mvrv),
    b = cvddScore(ratio);
  if (a === null) return b;
  return b === null ? a : (a + b) / 2;
}

const volRegime = pct =>
  pct === null
    ? { key: 'na', name: '样本不足' }
    : pct >= 80
      ? { key: 'high', name: '高波动' }
      : pct <= 25
        ? { key: 'low', name: '低波动' }
        : { key: 'normal', name: '正常波动' };

/* ---------- series ---------- */
function buildCycleSeries(data) {
  const n = data.price.length,
    price = data.price,
    mvrv = data.mvrv,
    cvdd = data.cvdd.map(v => (v > 0 ? v : null));
  const t = Array.from({ length: n }, (_, i) => (data.start + i) * CYCLE_DAY_MS);
  const realized = price.map((p, i) => p / mvrv[i]);
  const ratio = price.map((p, i) => (cvdd[i] ? p / cvdd[i] : null));
  const score = price.map((_, i) => valuationScore(mvrv[i], ratio[i]));
  // 30-day realised volatility, annualised, from daily log returns.
  const vol = Array(n).fill(null);
  const r = price.map((p, i) => (i ? Math.log(p / price[i - 1]) : 0));
  let sum = 0,
    sumSq = 0;
  for (let i = 1; i < n; i++) {
    sum += r[i];
    sumSq += r[i] ** 2;
    if (i > VOL_WINDOW) {
      sum -= r[i - VOL_WINDOW];
      sumSq -= r[i - VOL_WINDOW] ** 2;
    }
    if (i >= VOL_WINDOW) {
      const mean = sum / VOL_WINDOW;
      vol[i] = Math.sqrt(Math.max(0, sumSq / VOL_WINDOW - mean ** 2)) * Math.sqrt(365) * 100;
    }
  }
  // Percentile of today's volatility within the previous four years (strictly earlier days, no look-ahead).
  const volPct = Array(n).fill(null);
  for (let i = VOL_WINDOW + 180; i < n; i++) {
    let below = 0,
      count = 0;
    for (let j = Math.max(VOL_WINDOW, i - VOL_LOOKBACK); j < i; j++) {
      if (vol[j] === null) continue;
      count++;
      if (vol[j] < vol[i]) below++;
    }
    volPct[i] = count ? (below / count) * 100 : null;
  }
  return { t, price, mvrv, cvdd, realized, ratio, score, vol, volPct, n };
}

// Zig-zag on daily closes: a top is the highest close before a 75% fall, a bottom the lowest close before a 3x rally.
// The running high after the last confirmed bottom is returned as an unconfirmed top.
function findCyclePivots(price) {
  const pivots = [];
  let mode = 'up',
    hi = 0,
    lo = 0;
  for (let i = 0; i < price.length; i++) {
    if (mode === 'up') {
      if (price[i] > price[hi]) hi = i;
      if (price[i] <= price[hi] * (1 - TOP_DRAWDOWN)) {
        pivots.push({ type: 'top', i: hi });
        mode = 'down';
        lo = i;
      }
    } else {
      if (price[i] < price[lo]) lo = i;
      if (price[i] >= price[lo] * BOTTOM_RALLY) {
        pivots.push({ type: 'bottom', i: lo });
        mode = 'up';
        hi = i;
      }
    }
  }
  const pending =
    mode === 'up' ? { type: 'top', i: hi, confirmed: false } : { type: 'bottom', i: lo, confirmed: false };
  return { pivots, pending };
}

// Pair confirmed tops with the bottom that followed. The open cycle gets the running high and (if any) its low so far.
function cycleTable(series, pivots, pending) {
  const rows = [];
  pivots.forEach((p, k) => {
    if (p.type !== 'top') return;
    const bottom = pivots[k + 1]?.type === 'bottom' ? pivots[k + 1] : null;
    rows.push({ top: p.i, bottom: bottom?.i ?? null, confirmed: true });
  });
  if (pending.type === 'top') rows.push({ top: pending.i, bottom: null, confirmed: false });
  else if (rows.length && rows.at(-1).bottom === null) rows.at(-1).bottom = pending.i;
  return rows.map(row => {
    const top = row.top,
      bottom = row.bottom,
      price = series.price;
    // For the open cycle, measure the drawdown to the lowest close since the top.
    let low = bottom;
    if (low === null) {
      low = top;
      for (let i = top; i < series.n; i++) if (price[i] < price[low]) low = i;
    }
    return {
      ...row,
      low,
      drawdown: (price[low] / price[top] - 1) * 100,
      days: Math.round((series.t[low] - series.t[top]) / CYCLE_DAY_MS),
    };
  });
}

// What happened 1 and 2 years after days in each valuation zone (from 2012 on, the early data is too thin).
function zoneForwardStats(series) {
  const from = series.t.findIndex(t => t >= Date.UTC(2012, 0, 1));
  return CYCLE_ZONES.map((zone, z) => {
    const lower = z ? CYCLE_ZONES[z - 1].max : -1;
    const one = [],
      two = [];
    let days = 0;
    for (let i = Math.max(0, from); i < series.n; i++) {
      const s = series.score[i];
      if (s === null || s < lower || s >= zone.max) continue;
      days++;
      if (i + 365 < series.n) one.push(series.price[i + 365] / series.price[i] - 1);
      if (i + 730 < series.n) two.push(series.price[i + 730] / series.price[i] - 1);
    }
    const median = list => {
      if (!list.length) return null;
      const sorted = [...list].sort((a, b) => a - b),
        m = sorted.length >> 1;
      return (sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2) * 100;
    };
    return {
      zone,
      days,
      oneYear: median(one),
      oneYearUp: one.length ? (one.filter(v => v > 0).length / one.length) * 100 : null,
      twoYear: median(two),
      samples: one.length,
    };
  });
}

// The current reading. Realised price and CVDD move slowly, so a live price can be combined with the last daily values.
function assessCycle(series, livePrice) {
  const i = series.n - 1,
    price = Number.isFinite(livePrice) && livePrice > 0 ? livePrice : series.price[i],
    realized = series.realized[i],
    cvdd = series.cvdd[i],
    mvrv = price / realized,
    ratio = cvdd ? price / cvdd : null,
    score = valuationScore(mvrv, ratio),
    zone = cycleZone(score),
    regime = volRegime(series.volPct[i]);
  const levels = [
    { side: 'buy', label: '实现价格（MVRV = 1）', price: realized, note: '链上平均持币成本；跌破即进入历史底部区' },
    { side: 'buy', label: 'MVRV 0.75', price: realized * 0.75, note: '2018、2022 年大底附近' },
    cvdd && {
      side: 'buy',
      label: `CVDD × ${CVDD_BOTTOM_BAND[1]}`,
      price: cvdd * CVDD_BOTTOM_BAND[1],
      note: '历史底部带上沿',
    },
    cvdd && {
      side: 'buy',
      label: `CVDD × ${CVDD_BOTTOM_BAND[0]}`,
      price: cvdd * CVDD_BOTTOM_BAND[0],
      note: '历史底部带下沿（2015 年大底）',
    },
    { side: 'sell', label: 'MVRV 2.2', price: realized * 2.2, note: '进入高估区' },
    { side: 'sell', label: 'MVRV 2.8', price: realized * 2.8, note: '2021 年顶部附近' },
    cvdd && { side: 'sell', label: 'CVDD × 10', price: cvdd * 10, note: '2025 年顶部附近' },
  ]
    .filter(Boolean)
    .map(level => ({ ...level, distance: (level.price / price - 1) * 100 }))
    .sort((a, b) => b.price - a.price);
  return {
    price,
    realized,
    cvdd,
    mvrv,
    ratio,
    score,
    zone,
    regime,
    vol: series.vol[i],
    volPct: series.volPct[i],
    levels,
    advice: cycleAdvice(zone.key, regime.key),
    asOf: series.t[i],
    live: price !== series.price[i],
  };
}

function cycleAdvice(zone, vol) {
  if (zone === 'deep-value')
    return vol === 'high'
      ? '投降式下跌阶段：估值已在历史大底区，但波动剧烈，底部可能还要反复。分 4–6 批买入，每再跌 10–15% 加一批，不要一次满仓。'
      : '底部盘整阶段：估值在历史大底区、波动已回落，历史上是最好的长期买入窗口之一。按计划分批重仓或加大定投。';
  if (zone === 'value')
    return vol === 'high'
      ? '低估但波动大：逐步建仓，放慢节奏，每批间隔拉长。'
      : '低估区：逐步建仓或加大定投，回调时加仓。';
  if (zone === 'fair') return '合理区：以持有为主，维持正常定投，不追涨、不恐慌卖出。';
  if (zone === 'rich')
    return vol === 'high'
      ? '高估且波动放大：情绪升温，停止加仓，分批止盈并设好回撤止损。'
      : '高估区：停止加仓，开始分批止盈。注意：2021、2025 两轮顶部都出现在低波动的温和上涨中，安静不代表安全。';
  return '历史顶部区：大幅减仓、分批卖出，只保留少量底仓。过去每次进入这一区间后都出现了 75% 以上的回撤。';
}

/* ---------- rendering (browser only) ---------- */
const cycle = { series: null, pivots: null, table: null, stats: null, range: 'all', hover: null, meta: null };
const CYCLE_RANGES = {
  all: ['全部', null],
  since2015: ['2015 起', Date.UTC(2015, 0, 1)],
  '4y': ['近 4 年', 4 * 365],
  '1y': ['近 1 年', 365],
};
const fmtUsd = v =>
  v >= 1000 ? `$${Math.round(v).toLocaleString('en-US')}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(3)}`;
const fmtDate = t => new Date(t).toISOString().slice(0, 10);
const signed = (v, d = 0) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
const ZONE_COLORS = { 'deep-value': '#3dd6a0', value: '#8fd4b9', fair: '#f5bd57', rich: '#e9878f', bubble: '#ff6f7d' };

async function loadCycle() {
  const status = document.getElementById('cycleStatus');
  try {
    const res = await fetch('/api/cycle');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cycle.meta = data;
    cycle.series = buildCycleSeries(data);
    const { pivots, pending } = findCyclePivots(cycle.series.price);
    cycle.pivots = { pivots, pending };
    cycle.table = cycleTable(cycle.series, pivots, pending);
    cycle.stats = zoneForwardStats(cycle.series);
    status.textContent = `日线截至 ${fmtDate(cycle.series.t.at(-1))}${data.stale ? ' · 数据源暂不可用，显示上次缓存' : ''}${data.cvddAvailable ? '' : ' · CVDD 暂不可用，仅用 MVRV'}`;
    renderCycle();
  } catch (error) {
    status.textContent = `链上数据暂不可用（${error.message}），稍后自动重试`;
    setTimeout(loadCycle, 60000);
  }
}

function livePriceForCycle() {
  const t = typeof state !== 'undefined' ? state.ticker?.BTCUSDT : null;
  return t ? Number(t.lastPrice) : NaN;
}

function renderCycle() {
  if (!cycle.series) return;
  renderCycleNow();
  renderCycleTables();
  drawCycleChart();
}

function renderCycleNow() {
  const a = assessCycle(cycle.series, livePriceForCycle()),
    color = ZONE_COLORS[a.zone.key];
  document.getElementById('cycleNow').innerHTML = `
    <div class="cycle-gauge" style="--zone:${color}">
      <small>周期估值分（0 = 历史大底 · 100 = 历史大顶）</small>
      <div class="cycle-score"><strong>${Math.round(a.score)}</strong><span>/100</span></div>
      <div class="cycle-track">${CYCLE_ZONES.map((z, k) => `<i class="${z.key}" style="flex:${z.max - (k ? CYCLE_ZONES[k - 1].max : 0)}"></i>`).join('')}<b style="left:${Math.min(100, Math.max(0, a.score))}%"></b></div>
      <div class="cycle-zone"><b>${a.zone.name}</b><span>${a.zone.short} · ${a.zone.action}</span></div>
      <p class="cycle-advice">${a.advice}</p>
    </div>
    <div class="cycle-readings">
      <div><small>BTC ${a.live ? '实时价' : '日收盘'}</small><b>${fmtUsd(a.price)}</b></div>
      <div><small>MVRV</small><b>${a.mvrv.toFixed(2)}</b><em>${Math.round(mvrvScore(a.mvrv))} 分</em></div>
      <div><small>实现价格</small><b>${fmtUsd(a.realized)}</b><em>${signed((a.price / a.realized - 1) * 100)}</em></div>
      <div><small>CVDD</small><b>${a.cvdd ? fmtUsd(a.cvdd) : '--'}</b></div>
      <div><small>价格 ÷ CVDD</small><b>${a.ratio ? a.ratio.toFixed(2) + 'x' : '--'}</b><em>${a.ratio ? Math.round(cvddScore(a.ratio)) + ' 分' : ''}</em></div>
      <div><small>30 日波动率</small><b>${a.vol ? a.vol.toFixed(0) + '%' : '--'}</b><em>${a.regime.name}${a.volPct !== null ? ` · 4 年分位 ${Math.round(a.volPct)}%` : ''}</em></div>
    </div>
    <div class="cycle-ladder">
      <small>参考价位（按当前链上数据换算）</small>
      ${a.levels
        .map(
          l =>
            `<div class="${l.side}"><span>${l.side === 'buy' ? '买' : '卖'}</span><b>${fmtUsd(l.price)}</b><em>${signed(l.distance, 1)}</em><small>${l.label} · ${l.note}</small></div>`,
        )
        .join('')}
    </div>`;
}

function renderCycleTables() {
  const s = cycle.series,
    cell = i =>
      i === null
        ? '<td colspan="1">--</td>'
        : `<td><b>${fmtUsd(s.price[i])}</b><small>${fmtDate(s.t[i])}</small></td><td>${s.mvrv[i].toFixed(2)}</td><td>${s.ratio[i] ? s.ratio[i].toFixed(1) + 'x' : '--'}</td><td>${s.volPct[i] !== null ? Math.round(s.volPct[i]) + '%' : '--'}</td>`;
  document.getElementById('cycleTable').innerHTML = cycle.table
    .map(row => {
      const bottomCells =
        row.bottom !== null
          ? cell(row.bottom)
          : `<td colspan="4" class="muted">尚未确认 · 目前最低 ${fmtUsd(s.price[row.low])}（${fmtDate(s.t[row.low])}）</td>`;
      return `<tr class="${row.confirmed ? '' : 'open'}"><td>${new Date(s.t[row.top]).getUTCFullYear()}${row.confirmed ? '' : ' 本轮'}</td>${cell(row.top)}${bottomCells}<td class="neg">${row.drawdown.toFixed(0)}%</td><td>${row.days} 天</td></tr>`;
    })
    .join('');
  document.getElementById('cycleStats').innerHTML = cycle.stats
    .map(
      st =>
        `<tr><td><i style="background:${ZONE_COLORS[st.zone.key]}"></i>${st.zone.name}</td><td>${st.days}</td><td class="${st.oneYear >= 0 ? 'pos' : 'neg'}">${st.oneYear === null ? '--' : signed(st.oneYear)}</td><td>${st.oneYearUp === null ? '--' : Math.round(st.oneYearUp) + '%'}</td><td class="${st.twoYear >= 0 ? 'pos' : 'neg'}">${st.twoYear === null ? '--' : signed(st.twoYear)}</td></tr>`,
    )
    .join('');
}

function cycleRangeStart() {
  const [, value] = CYCLE_RANGES[cycle.range],
    s = cycle.series;
  if (value === null) return 0;
  if (value > 1e9)
    return Math.max(
      0,
      s.t.findIndex(t => t >= value),
    );
  return Math.max(0, s.n - value);
}

function drawCycleChart() {
  const s = cycle.series,
    canvas = document.getElementById('cycleChart');
  if (!s || !canvas) return;
  const narrow = canvas.getBoundingClientRect().width < 600,
    { context: c, width, height } = setupCanvas('cycleChart', narrow ? 380 : 470);
  const start = cycleRangeStart(),
    end = s.n - 1,
    pad = { l: narrow ? 46 : 58, r: 10, t: 10, b: 20 },
    gap = 14,
    plotH = height - pad.t - pad.b - gap * 2,
    priceH = plotH * 0.6,
    mvrvH = plotH * 0.2,
    volH = plotH * 0.2,
    top1 = pad.t,
    top2 = top1 + priceH + gap,
    top3 = top2 + mvrvH + gap,
    x = i => pad.l + ((i - start) / Math.max(1, end - start)) * (width - pad.l - pad.r),
    idx = px => Math.round(start + ((px - pad.l) / (width - pad.l - pad.r)) * (end - start));
  cycle.geom = { pad, start, end, idx, width, height, top1, top3, volH };
  c.clearRect(0, 0, width, height);
  c.font = '9px DM Mono, monospace';

  // price panel (log scale) with realised price, CVDD bottom band and the MVRV 2.8 line
  let lo = Infinity,
    hi = 0;
  for (let i = start; i <= end; i++) {
    lo = Math.min(lo, s.price[i]);
    hi = Math.max(hi, s.price[i]);
  }
  hi *= 2.6; // headroom for top labels
  lo /= 1.8;
  const yP = v => top1 + (1 - (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * priceH;
  c.strokeStyle = '#17334f';
  c.fillStyle = '#7893ad';
  c.lineWidth = 1;
  for (let e = Math.ceil(Math.log10(lo)); e <= Math.floor(Math.log10(hi)); e++) {
    const v = 10 ** e,
      y = yP(v);
    c.beginPath();
    c.moveTo(pad.l, y);
    c.lineTo(width - pad.r, y);
    c.stroke();
    c.fillText(v >= 1000 ? `$${v / 1000}k` : `$${v}`, 4, y + 3);
  }
  // valuation zone strip at the bottom of the price panel
  for (let px = pad.l; px < width - pad.r; px++) {
    const sc = s.score[Math.min(end, Math.max(start, idx(px)))];
    if (sc === null) continue;
    c.fillStyle = ZONE_COLORS[cycleZone(sc).key];
    c.fillRect(px, top1 + priceH - 5, 1, 5);
  }
  // everything below is clipped to the price panel
  c.save();
  c.beginPath();
  c.rect(pad.l, top1, width - pad.l - pad.r, priceH - 5);
  c.clip();
  // CVDD bottom band
  c.fillStyle = 'rgba(61,214,160,0.14)';
  c.beginPath();
  let begun = false;
  for (let i = start; i <= end; i++)
    if (s.cvdd[i]) ((begun ? c.lineTo : c.moveTo).call(c, x(i), yP(s.cvdd[i] * CVDD_BOTTOM_BAND[1])), (begun = true));
  for (let i = end; i >= start; i--) if (s.cvdd[i]) c.lineTo(x(i), yP(s.cvdd[i] * CVDD_BOTTOM_BAND[0]));
  c.closePath();
  c.fill();
  const line = (values, color, w = 1.2, dash = []) => {
    c.strokeStyle = color;
    c.lineWidth = w;
    c.setLineDash(dash);
    c.beginPath();
    let on = false;
    for (let i = start; i <= end; i++) {
      const v = values(i);
      if (!(v > 0)) {
        on = false;
        continue;
      }
      on ? c.lineTo(x(i), yP(v)) : c.moveTo(x(i), yP(v));
      on = true;
    }
    c.stroke();
    c.setLineDash([]);
  };
  line(i => s.realized[i] * 2.8, 'rgba(255,111,125,0.7)', 1, [4, 4]);
  line(i => s.realized[i], '#58b8ff', 1.2, [5, 3]);
  line(i => s.price[i], '#e8f2fb', 1.4);
  c.restore();
  // cycle markers
  const marks = [];
  cycle.table.forEach(row => {
    marks.push({ i: row.top, type: 'top', confirmed: row.confirmed });
    if (row.bottom !== null) marks.push({ i: row.bottom, type: 'bottom', confirmed: true });
  });
  marks
    .filter(m => m.i >= start)
    .forEach(m => {
      const px = x(m.i),
        py = yP(s.price[m.i]),
        up = m.type === 'bottom';
      c.fillStyle = up ? '#3dd6a0' : m.confirmed ? '#ff6f7d' : '#f5bd57';
      c.beginPath();
      c.moveTo(px, py + (up ? 6 : -6));
      c.lineTo(px - 4, py + (up ? 13 : -13));
      c.lineTo(px + 4, py + (up ? 13 : -13));
      c.fill();
      // Narrow screens get a compact label so neighbouring cycles don't collide.
      const p = s.price[m.i],
        compact = p >= 1000 ? `$${(p / 1000).toFixed(p >= 1e4 ? 0 : 1)}k` : fmtUsd(p),
        label = narrow
          ? `${compact} '${fmtDate(s.t[m.i]).slice(2, 4)}`
          : `${fmtUsd(p)} ${fmtDate(s.t[m.i]).slice(0, 7)}`,
        w = c.measureText(label).width;
      const ly = up ? Math.min(top1 + priceH - 8, py + 24) : Math.max(top1 + 9, py - 17);
      c.fillText(label, Math.min(width - pad.r - w, Math.max(pad.l, px - w / 2)), ly);
    });

  // MVRV panel
  const mv = [];
  for (let i = start; i <= end; i++) mv.push(s.mvrv[i]);
  const mvHi = Math.min(6, Math.max(3, ...mv) * 1.05),
    mvLo = Math.min(0.5, ...mv) * 0.95,
    yM = v => top2 + (1 - (Math.min(v, mvHi) - mvLo) / (mvHi - mvLo)) * mvrvH;
  [
    [1, 'rgba(61,214,160,0.8)'],
    [2.8, 'rgba(255,111,125,0.8)'],
  ].forEach(([v, color]) => {
    c.strokeStyle = color;
    c.setLineDash([3, 3]);
    c.beginPath();
    c.moveTo(pad.l, yM(v));
    c.lineTo(width - pad.r, yM(v));
    c.stroke();
    c.setLineDash([]);
    c.fillStyle = color;
    c.fillText(v.toFixed(1), 4, yM(v) + 3);
  });
  c.fillStyle = '#7893ad';
  const mvLabel = `MVRV（坐标上限 ${mvHi.toFixed(1)}）`;
  c.fillText(mvLabel, width - pad.r - c.measureText(mvLabel).width, top2 + 9);
  c.strokeStyle = '#58b8ff';
  c.lineWidth = 1.2;
  c.beginPath();
  for (let i = start; i <= end; i++) (i === start ? c.moveTo : c.lineTo).call(c, x(i), yM(s.mvrv[i]));
  c.stroke();

  // volatility panel, shaded where volatility is in the top 20% of the previous four years
  let vHi = 0;
  for (let i = start; i <= end; i++) if (s.vol[i]) vHi = Math.max(vHi, s.vol[i]);
  vHi *= 1.05;
  const yV = v => top3 + (1 - v / vHi) * volH;
  c.fillStyle = 'rgba(245,189,87,0.12)';
  for (let px = pad.l; px < width - pad.r; px++) {
    const p = s.volPct[Math.min(end, Math.max(start, idx(px)))];
    if (p !== null && p >= 80) c.fillRect(px, top3, 1, volH);
  }
  c.fillStyle = '#7893ad';
  c.fillText('30 日波动率（年化）', width - pad.r - c.measureText('30 日波动率（年化）').width, top3 + 9);
  c.fillText(`${Math.round(vHi)}%`, 4, top3 + 8);
  c.strokeStyle = '#f5bd57';
  c.beginPath();
  let on = false;
  for (let i = start; i <= end; i++) {
    if (s.vol[i] === null) continue;
    on ? c.lineTo(x(i), yV(s.vol[i])) : c.moveTo(x(i), yV(s.vol[i]));
    on = true;
  }
  c.stroke();

  // year ticks
  c.fillStyle = '#7893ad';
  const years = new Date(s.t[end]).getUTCFullYear() - new Date(s.t[start]).getUTCFullYear(),
    step = years > 10 ? 2 : 1;
  for (let y = new Date(s.t[start]).getUTCFullYear() + 1; y <= new Date(s.t[end]).getUTCFullYear(); y += step) {
    const i = s.t.findIndex(t => t >= Date.UTC(y, 0, 1));
    if (i > start) c.fillText(String(y), x(i) - 12, height - 5);
  }
  if (years < 1) c.fillText(fmtDate(s.t[start]), pad.l, height - 5);

  // hover crosshair
  if (cycle.hover !== null) {
    const i = cycle.hover,
      px = x(i);
    c.strokeStyle = 'rgba(232,242,251,0.35)';
    c.beginPath();
    c.moveTo(px, top1);
    c.lineTo(px, top3 + volH);
    c.stroke();
  }
}

function cycleTooltip(i) {
  const s = cycle.series,
    tip = document.getElementById('cycleTip');
  if (i === null) return (tip.hidden = true);
  const sc = s.score[i],
    zone = sc === null ? null : cycleZone(sc);
  tip.hidden = false;
  tip.innerHTML = `<b>${fmtDate(s.t[i])}</b><span>价格 ${fmtUsd(s.price[i])}</span><span>MVRV ${s.mvrv[i].toFixed(2)} · 实现价格 ${fmtUsd(s.realized[i])}</span><span>CVDD ${s.cvdd[i] ? fmtUsd(s.cvdd[i]) + ` · 价格/CVDD ${s.ratio[i].toFixed(1)}x` : '--'}</span><span>30 日波动 ${s.vol[i] ? s.vol[i].toFixed(0) + '%' : '--'}${s.volPct[i] !== null ? ` · 分位 ${Math.round(s.volPct[i])}%` : ''}</span>${zone ? `<span style="color:${ZONE_COLORS[zone.key]}">估值分 ${Math.round(sc)} · ${zone.name}</span>` : ''}`;
  const g = cycle.geom,
    px = g.pad.l + ((i - g.start) / Math.max(1, g.end - g.start)) * (g.width - g.pad.l - g.pad.r);
  tip.style.left = `${px > g.width * 0.6 ? px - tip.offsetWidth - 12 : px + 12}px`;
  tip.style.top = '12px';
}

function initCycle() {
  const ranges = document.getElementById('cycleRanges');
  ranges.innerHTML = Object.entries(CYCLE_RANGES)
    .map(
      ([key, [label]]) =>
        `<button data-range="${key}" class="${key === cycle.range ? 'active' : ''}">${label}</button>`,
    )
    .join('');
  ranges.querySelectorAll('button').forEach(
    button =>
      (button.onclick = () => {
        cycle.range = button.dataset.range;
        ranges.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === button));
        drawCycleChart();
      }),
  );
  const canvas = document.getElementById('cycleChart');
  const move = clientX => {
    if (!cycle.geom) return;
    const box = canvas.getBoundingClientRect(),
      g = cycle.geom,
      px = clientX - box.left;
    if (px < g.pad.l || px > g.width - g.pad.r) return leave();
    cycle.hover = Math.min(g.end, Math.max(g.start, g.idx(px)));
    drawCycleChart();
    cycleTooltip(cycle.hover);
  };
  const leave = () => {
    cycle.hover = null;
    drawCycleChart();
    cycleTooltip(null);
  };
  canvas.addEventListener('mousemove', e => move(e.clientX));
  canvas.addEventListener('mouseleave', leave);
  canvas.addEventListener('touchstart', e => move(e.touches[0].clientX), { passive: true });
  canvas.addEventListener('touchmove', e => move(e.touches[0].clientX), { passive: true });
  addEventListener('resize', () => drawCycleChart());
  // The verdict uses the live Binance price; refresh it as the ticker updates.
  setInterval(() => cycle.series && renderCycleNow(), 30000);
  loadCycle();
}

if (typeof module !== 'undefined')
  module.exports = {
    interpolate,
    mvrvScore,
    cvddScore,
    valuationScore,
    cycleZone,
    volRegime,
    buildCycleSeries,
    findCyclePivots,
    cycleTable,
    zoneForwardStats,
    assessCycle,
    CYCLE_ZONES,
  };
