// Factor vector analysis.
// Build stationary "primitives" from the data the dashboard already has (Binance klines + USD-M futures history),
// combine every pair with + − × ÷, and score each resulting time vector against forward returns.
// Ranking and direction come from the first 70% of the sample only; the last 30% is never used to choose anything,
// so its numbers are the honest read. All analysis functions are pure so `node --test` can exercise them.

const FX_BT =
  typeof window === 'undefined' ? require('./backtest.js') : { FRAME_MS, OI_PERIOD, FEE, slippageFor, BACKTEST_BARS };
const FX_Z_WIN = 60; // rolling window for z-scores and percentile ranks
const FX_Z_CAP = 5; // winsorise z so one spike cannot dominate a product
const FX_SPLIT = 0.7; // in-sample share
const FX_MIN_BARS = 200; // fewer usable bars than this and the IC is mostly noise
const FX_TOP = 20;
const FX_CORR_MAX = 0.7; // composite members must be less correlated than this
const FX_COMPOSITE_MAX = 5;
const FX_IC_BLOCKS = 5;

const FX_PRIMS = [
  { key: 'ret1', label: '1根收益', group: 'kline', desc: '最近一根 K 线对数收益' },
  { key: 'mom6', label: '6根动量', group: 'kline', desc: '最近 6 根累计对数收益' },
  { key: 'mom24', label: '24根动量', group: 'kline', desc: '最近 24 根累计对数收益' },
  { key: 'emaGap', label: 'EMA50乖离', group: 'kline', desc: '收盘价 ÷ EMA50 − 1' },
  { key: 'bbPos', label: '布林位置', group: 'kline', desc: '(收盘 − 20 均值) ÷ 20 标准差' },
  { key: 'rv20', label: '实现波动', group: 'kline', desc: '20 根对数收益标准差' },
  { key: 'range', label: '振幅', group: 'kline', desc: '(最高 − 最低) ÷ 收盘' },
  { key: 'clv', label: '收盘位置', group: 'kline', desc: '收盘在当根高低区间的位置，-1 最低 ~ +1 最高' },
  { key: 'tbr', label: '主动买占比', group: 'kline', desc: '现货主动买入额 ÷ 成交额 − 0.5' },
  { key: 'flow6', label: '6根净流', group: 'kline', desc: '6 根 (主动买 − 主动卖) ÷ 成交额' },
  { key: 'volRel', label: '量能比', group: 'kline', desc: 'log(成交额 ÷ 20 根均值)' },
  { key: 'tsize', label: '单笔金额', group: 'kline', desc: 'log(成交额 ÷ 成交笔数)，大单活跃度' },
  { key: 'oiChg', label: 'OI变化', group: 'deriv', desc: '合约未平仓量（币本位）单周期对数变化' },
  { key: 'oiLev', label: 'OI/成交额', group: 'deriv', desc: 'log(OI 价值 ÷ 24 根成交额)，杠杆拥挤度' },
  { key: 'lsAcct', label: '账户多空比', group: 'deriv', desc: 'log(全市场多空账户比)' },
  { key: 'lsTop', label: '大户持仓比', group: 'deriv', desc: 'log(前 20% 大户持仓多空比)' },
  { key: 'takerF', label: '合约主动买卖比', group: 'deriv', desc: 'log(永续 taker 买 ÷ 卖)' },
  { key: 'basis', label: '永续基差', group: 'deriv', desc: '(永续 − 指数) ÷ 指数' },
  { key: 'funding', label: '资金费率', group: 'deriv', desc: '最近一次已结算资金费率' },
];
const FX_OP_SYMBOL = { add: '+', sub: '−', mul: '×', div: '÷' };

/* ---------- small numeric helpers ---------- */
const fxFinite = v => (Number.isFinite(v) ? v : NaN);
function fxEma(values, n) {
  const out = [],
    k = 2 / (n + 1);
  values.forEach((v, i) => out.push(i ? v * k + out[i - 1] * (1 - k) : v));
  return out;
}
// Calls fn(window, i) for every i whose trailing `w` values are all finite; NaN otherwise.
function fxRolling(values, w, fn) {
  const out = new Array(values.length).fill(NaN);
  let run = 0; // consecutive finite values ending at i
  for (let i = 0; i < values.length; i++) {
    run = Number.isFinite(values[i]) ? run + 1 : 0;
    if (run >= w) out[i] = fn(values.slice(i - w + 1, i + 1), values[i]);
  }
  return out;
}
const fxMean = a => a.reduce((s, v) => s + v, 0) / a.length;
function fxSd(a) {
  const m = fxMean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
}
const fxRollSum = (values, w) => fxRolling(values, w, a => a.reduce((s, v) => s + v, 0));
const fxRollMean = (values, w) => fxRolling(values, w, fxMean);
const fxRollSd = (values, w) => fxRolling(values, w, fxSd);
function fxRollZ(values, w) {
  return fxRolling(values, w, (a, v) => {
    const min = Math.min(...a),
      max = Math.max(...a);
    if (max - min <= 1e-12 * Math.max(1, Math.abs(max))) return 0; // flat window carries no information
    const z = (v - fxMean(a)) / fxSd(a);
    return Math.max(-FX_Z_CAP, Math.min(FX_Z_CAP, z));
  });
}
// Share of the trailing window at or below the current value, in (0, 1].
const fxRollRank = (values, w) => fxRolling(values, w, (a, v) => a.filter(x => x <= v).length / a.length);

// Average ranks (ties share the mean rank).
function fxRanks(values) {
  const order = values.map((v, i) => i).sort((a, b) => values[a] - values[b]),
    ranks = new Array(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && values[order[j + 1]] === values[order[i]]) j++;
    const r = (i + j) / 2;
    for (let k = i; k <= j; k++) ranks[order[k]] = r;
    i = j + 1;
  }
  return ranks;
}
function fxPearson(x, y) {
  const n = x.length;
  if (n < 3) return NaN;
  const mx = fxMean(x),
    my = fxMean(y);
  let sxy = 0,
    sxx = 0,
    syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx,
      dy = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}
const fxSpearman = (x, y) => fxPearson(fxRanks(x), fxRanks(y));

// Inverse standard normal CDF (Acklam), accurate to ~1e-9 — enough for a significance line.
function fxInvNorm(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239],
    b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572],
    c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783],
    d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416],
    lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -fxInvNorm(1 - p);
  const q = p - 0.5,
    r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/* ---------- primitives ---------- */
// Value of a time-stamped series as known at each bar's close. A point stamped t only counts as known at
// t + lag (one statistics period for Binance futures data, whose stamps can mark the start of the period).
function fxAlign(rows, points, span, lag, maxStale) {
  let j = -1;
  return rows.map(row => {
    const end = row.t + span;
    while (j + 1 < points.length && points[j + 1].t + lag <= end) j++;
    const p = j >= 0 ? points[j] : null;
    return p && end - (p.t + lag) <= maxStale ? fxFinite(p.v) : NaN;
  });
}
function fxRawSeries(rows, deriv, frame) {
  const n = rows.length,
    c = rows.map(r => r.c),
    q = rows.map(r => r.q),
    gen = f => Array.from({ length: n }, (_, i) => fxFinite(f(i))),
    logRet = k => gen(i => (i >= k ? Math.log(c[i] / c[i - k]) : NaN)),
    out = {};
  out.ret1 = logRet(1);
  out.mom6 = logRet(6);
  out.mom24 = logRet(24);
  const e50 = fxEma(c, 50);
  out.emaGap = gen(i => (i >= 49 ? c[i] / e50[i] - 1 : NaN));
  const m20 = fxRollMean(c, 20),
    s20 = fxRollSd(c, 20);
  out.bbPos = gen(i => (s20[i] > 0 ? (c[i] - m20[i]) / s20[i] : Number.isFinite(m20[i]) ? 0 : NaN));
  out.rv20 = fxRollSd(out.ret1, 20);
  out.range = gen(i => (rows[i].h - rows[i].l) / c[i]);
  out.clv = gen(i => {
    const r = rows[i],
      span = r.h - r.l;
    return span > 0 ? (r.c - r.l - (r.h - r.c)) / span : 0;
  });
  out.tbr = gen(i => (q[i] > 0 ? rows[i].tb / q[i] - 0.5 : NaN));
  const net = gen(i => 2 * rows[i].tb - q[i]),
    net6 = fxRollSum(net, 6),
    q6 = fxRollSum(q, 6);
  out.flow6 = gen(i => (q6[i] > 0 ? net6[i] / q6[i] : NaN));
  const q20 = fxRollMean(q, 20);
  out.volRel = gen(i => (q[i] > 0 && q20[i] > 0 ? Math.log(q[i] / q20[i]) : NaN));
  out.tsize = gen(i => (rows[i].n > 0 && q[i] > 0 ? Math.log(q[i] / rows[i].n) : NaN));
  if (deriv) {
    const span = FX_BT.FRAME_MS[frame],
      period = FX_BT.FRAME_MS[deriv.period] || span,
      stale = 2 * Math.max(span, period),
      align = (points, f = v => v) =>
        fxAlign(rows, points || [], span, period, stale).map(v => (Number.isFinite(v) ? fxFinite(f(v)) : NaN)),
      oi = align((deriv.oi || []).map(p => ({ t: p.t, v: p.oi }))),
      oiv = align((deriv.oi || []).map(p => ({ t: p.t, v: p.oiv }))),
      q24 = fxRollSum(q, 24),
      log = v => (v > 0 ? Math.log(v) : NaN);
    out.oiChg = gen(i => (i && oi[i] > 0 && oi[i - 1] > 0 ? Math.log(oi[i] / oi[i - 1]) : NaN));
    out.oiLev = gen(i => (oiv[i] > 0 && q24[i] > 0 ? Math.log(oiv[i] / q24[i]) : NaN));
    out.lsAcct = align(deriv.lsAcct, log);
    out.lsTop = align(deriv.lsTop, log);
    out.takerF = align(deriv.takerF, log);
    out.basis = align(deriv.basis);
    // Funding is settled (and known) at fundingTime, every 8 h on most symbols.
    out.funding = fxAlign(rows, deriv.funding || [], span, 0, 2 * Math.max(span, 8 * 36e5));
  }
  return out;
}
function fxPrimitives(rows, deriv, frame, win = FX_Z_WIN) {
  const raw = fxRawSeries(rows, deriv, frame);
  return FX_PRIMS.filter(def => raw[def.key]).map(def => {
    const z = fxRollZ(raw[def.key], win);
    return { ...def, z, u: fxRollRank(raw[def.key], win), valid: z.filter(Number.isFinite).length };
  });
}

/* ---------- candidate factors ---------- */
function fxSpecs(prims, ops = { add: true, sub: true, mul: true, div: true }) {
  const specs = prims.map(a => ({ op: 'one', a, label: a.label }));
  for (let i = 0; i < prims.length; i++)
    for (let j = i + 1; j < prims.length; j++) {
      const a = prims[i],
        b = prims[j];
      for (const op of ['add', 'sub', 'mul'])
        if (ops[op]) specs.push({ op, a, b, label: `${a.label} ${FX_OP_SYMBOL[op]} ${b.label}` });
      // a÷b and b÷a are different factors, so both are tried.
      if (ops.div)
        specs.push(
          { op: 'div', a, b, label: `${a.label} ÷ ${b.label}` },
          { op: 'div', a: b, b: a, label: `${b.label} ÷ ${a.label}` },
        );
    }
  return specs;
}
// + − × act on rolling z-scores; ÷ acts on rolling percentile ranks shifted to [0.5, 1.5] so it never divides by ~0.
function fxValue(spec, i) {
  if (spec.values) return spec.values[i];
  const a = spec.a,
    b = spec.b;
  switch (spec.op) {
    case 'one':
      return a.z[i];
    case 'add':
      return a.z[i] + b.z[i];
    case 'sub':
      return a.z[i] - b.z[i];
    case 'mul':
      return a.z[i] * b.z[i];
    case 'div':
      return (a.u[i] + 0.5) / (b.u[i] + 0.5);
  }
  return NaN;
}
function fxDescribe(spec) {
  if (spec.values) return spec.desc || '';
  if (spec.op === 'one') return spec.a.desc;
  if (spec.op === 'div') return `「${spec.a.label}」与「${spec.b.label}」的 60 根滚动分位之比：前者相对后者越强，值越大`;
  const verb = { add: '同时偏高（共振）', sub: '的差值（前者强于后者）', mul: '的交互项（同号为正、异号为负）' }[spec.op];
  return `「${spec.a.label}」与「${spec.b.label}」滚动 Z 值${verb}`;
}

/* ---------- evaluation ---------- */
function fxQuintiles(x, y, dir) {
  const order = x.map((_, i) => i).sort((a, b) => dir * x[a] - dir * x[b]),
    out = [];
  for (let k = 0; k < 5; k++) {
    const part = order.slice(Math.floor((k * order.length) / 5), Math.floor(((k + 1) * order.length) / 5));
    out.push(part.length ? fxMean(part.map(i => y[i])) * 1e4 : NaN);
  }
  return out;
}
// Vectorised long/short replay. Signal = factor standardised with in-sample mean/sd (so the out-of-sample part
// never sees its own statistics), clipped to ±1. With an h-bar horizon the position is the average of the last h
// signals (overlapping sleeves). Decided at a bar's close, held over the next bar open-to-open, cost on every change.
function fxBacktest(ctx, values, dir, mu, sd) {
  const { rows, idx, split, h, cost, frame } = ctx,
    o = rows.map(r => r.o),
    first = idx[0],
    oosStart = idx[split],
    last = rows.length - 3, // position at j earns o[j+1] → o[j+2]
    sig = j =>
      j >= first && Number.isFinite(values[j]) && sd > 0
        ? Math.max(-2, Math.min(2, (dir * (values[j] - mu)) / sd)) / 2
        : 0;
  const curve = [],
    seg = { is: [], oos: [] },
    turn = { is: 0, oos: 0 };
  let eq = 1,
    hold = 1,
    prevPos = 0;
  for (let j = first; j <= last; j++) {
    let pos = 0;
    for (let k = 0; k < h; k++) pos += sig(j - k);
    pos /= h;
    const bar = o[j + 2] / o[j + 1] - 1,
      change = Math.abs(pos - prevPos),
      pnl = pos * bar - cost * change,
      key = j < oosStart ? 'is' : 'oos';
    eq *= 1 + pnl;
    hold *= 1 + bar;
    seg[key].push({ pnl, bar, pos });
    turn[key] += change;
    prevPos = pos;
    curve.push({ t: rows[j + 1].t, eq, hold });
  }
  const perYear = (365 * 864e5) / FX_BT.FRAME_MS[frame],
    stats = key => {
      const s = seg[key];
      if (!s.length) return null;
      let e = 1,
        peak = 1,
        dd = 0,
        hEq = 1;
      for (const r of s) {
        e *= 1 + r.pnl;
        hEq *= 1 + r.bar;
        peak = Math.max(peak, e);
        dd = Math.max(dd, 1 - e / peak);
      }
      const pnl = s.map(r => r.pnl),
        m = fxMean(pnl),
        d = fxSd(pnl);
      return {
        returnPct: (e - 1) * 100,
        holdPct: (hEq - 1) * 100,
        maxDrawdown: dd * 100,
        sharpe: d > 0 ? (m / d) * Math.sqrt(perYear) : 0,
        hitRate: (() => {
          const active = s.filter(r => r.pos !== 0);
          return active.length ? (active.filter(r => r.pos * r.bar > 0).length / active.length) * 100 : 0;
        })(),
        turnover: turn[key] / s.length,
        bars: s.length,
      };
    };
  return { curve, oosIndex: curve.findIndex(p => p.t > rows[oosStart].t), is: stats('is'), oos: stats('oos') };
}
function fxScore(spec, ctx) {
  const { idx, split, y, yRankIS, yRankOOS, blocks } = ctx,
    x = idx.map(i => fxValue(spec, i)),
    xIS = x.slice(0, split),
    xOOS = x.slice(split);
  if (!x.every(Number.isFinite) || fxSd(xIS) === 0) return null;
  const isIC = fxPearson(fxRanks(xIS), yRankIS),
    oosIC = fxPearson(fxRanks(xOOS), yRankOOS);
  if (!Number.isFinite(isIC)) return null;
  const dir = isIC >= 0 ? 1 : -1,
    blockIC = blocks.map(([a, b]) => dir * fxSpearman(xIS.slice(a, b), y.slice(a, b))).filter(Number.isFinite),
    icSd = blockIC.length > 1 ? fxSd(blockIC) : 0;
  return {
    spec,
    label: spec.label,
    isIC,
    oosIC: Number.isFinite(oosIC) ? oosIC : 0,
    dir,
    icir: icSd > 0 ? fxMean(blockIC) / icSd : 0,
    x,
  };
}
function fxVerdict(e, noise) {
  if (Math.abs(e.isIC) < noise) return ['噪声内', 'muted'];
  const kept = e.dir * e.oosIC;
  if (kept >= 0.5 * Math.abs(e.isIC)) return ['稳健', 'good'];
  if (kept > 0) return ['样本外衰减', 'neutral'];
  return ['样本外失效', 'bad'];
}
// Everything a detail view needs for one scored factor.
function fxDetail(e, ctx) {
  const n = ctx.rows.length,
    values = Array.from({ length: n }, (_, i) => (i <= n - 2 ? fxValue(e.spec, i) : NaN)),
    xIS = e.x.slice(0, ctx.split),
    mu = fxMean(xIS),
    sd = fxSd(xIS),
    y = ctx.y,
    liveIndex = n - 2, // the last row is the still-forming bar
    live = values[liveIndex];
  return {
    ...e,
    desc: fxDescribe(e.spec),
    mu,
    sd,
    oosT: e.oosIC * Math.sqrt(Math.max(1, (ctx.idx.length - ctx.split) / ctx.h - 2)),
    quintIS: fxQuintiles(xIS, y.slice(0, ctx.split), e.dir),
    quintOOS: fxQuintiles(e.x.slice(ctx.split), y.slice(ctx.split), e.dir),
    signal: Number.isFinite(live) && sd > 0 ? Math.max(-2, Math.min(2, (e.dir * (live - mu)) / sd)) / 2 : null,
    backtest: fxBacktest(ctx, values, e.dir, mu, sd),
  };
}

// opts: { horizon, scope: 'all' | 'kline', ops, slippage }
function fxAnalyze(rows, deriv, frame, opts = {}) {
  const h = Math.max(1, opts.horizon || 3),
    n = rows.length,
    prims = fxPrimitives(rows, deriv, frame);
  // Evaluation bars: every chosen primitive is defined, the bar is closed, and the forward window fits.
  const windowFor = use => {
    const idx = [];
    for (let i = 0; i <= n - 3 - h; i++) if (use.every(p => Number.isFinite(p.z[i]))) idx.push(i);
    return idx;
  };
  let scope = opts.scope === 'kline' ? 'kline' : 'all',
    fallback = null,
    use = prims.filter(p => p.group === 'kline' && p.valid >= FX_MIN_BARS),
    idx;
  if (scope === 'all') {
    const derivUse = prims.filter(p => p.group === 'deriv' && p.valid >= FX_MIN_BARS);
    idx = windowFor(use.concat(derivUse));
    if (derivUse.length && idx.length >= FX_MIN_BARS) use = use.concat(derivUse);
    else {
      fallback = derivUse.length ? '衍生品与 K 线重叠样本不足' : '该周期衍生品历史不足（Binance 只保留约 30 天）';
      scope = 'kline';
    }
  }
  idx = windowFor(use);
  // A primitive that is flat over the whole sample (e.g. funding on a 1m chart) carries nothing.
  use = use.filter(p => fxSd(idx.map(i => p.z[i])) > 0);
  if (idx.length < FX_MIN_BARS) throw new Error(`可用样本 ${idx.length} 根，少于 ${FX_MIN_BARS} 根`);
  const o = rows.map(r => r.o),
    split = Math.floor(idx.length * FX_SPLIT),
    y = idx.map(i => o[i + 1 + h] / o[i + 1] - 1),
    blockLen = Math.floor(split / FX_IC_BLOCKS),
    ctx = {
      rows,
      idx,
      split,
      h,
      y,
      frame,
      cost: FX_BT.FEE + (opts.slippage ?? 0),
      yRankIS: fxRanks(y.slice(0, split)),
      yRankOOS: fxRanks(y.slice(split)),
      blocks: Array.from({ length: FX_IC_BLOCKS }, (_, k) => [k * blockLen, (k + 1) * blockLen]),
    };
  const specs = fxSpecs(use, opts.ops),
    scored = specs.map(spec => fxScore(spec, ctx)).filter(Boolean);
  scored.sort((a, b) => Math.abs(b.isIC) - Math.abs(a.isIC));
  // Best |IC| you would expect from this many tries on pure noise (Bonferroni, 95%). Overlapping h-bar returns
  // share information, so the effective sample is N / h.
  const nEff = Math.max(3, split / h),
    noise = fxInvNorm(1 - 0.025 / Math.max(1, scored.length)) / Math.sqrt(nEff - 1);
  scored.forEach(e => (e.verdict = fxVerdict(e, noise)));
  const top = scored.slice(0, FX_TOP).map(e => fxDetail(e, ctx));

  // Composite: greedy, decorrelated, significant in-sample factors; weights and scaling use in-sample data only.
  const signedIS = e => {
      const xs = e.x.slice(0, split),
        m = fxMean(xs),
        s = fxSd(xs);
      return xs.map(v => (e.dir * (v - m)) / s);
    },
    chosen = [];
  for (const e of scored.slice(0, 120)) {
    if (chosen.length >= FX_COMPOSITE_MAX || Math.abs(e.isIC) < noise) break;
    const s = signedIS(e);
    if (chosen.every(c => Math.abs(fxPearson(s, c.s)) < FX_CORR_MAX)) chosen.push({ e, s });
  }
  let composite = null;
  if (chosen.length) {
    const members = chosen.map(({ e }) => {
        const xs = e.x.slice(0, split);
        return { e, m: fxMean(xs), s: fxSd(xs) };
      }),
      values = Array.from({ length: n }, (_, i) => {
        if (i > n - 2) return NaN;
        let sum = 0;
        for (const { e, m, s } of members) {
          const v = fxValue(e.spec, i);
          if (!Number.isFinite(v)) return NaN;
          sum += Math.max(-3, Math.min(3, (e.dir * (v - m)) / s));
        }
        return sum / members.length;
      }),
      spec = { values, label: '合成因子', desc: chosen.map(c => c.e.label).join(' ⊕ ') },
      scoredComposite = fxScore(spec, ctx);
    if (scoredComposite) {
      scoredComposite.verdict = fxVerdict(scoredComposite, noise);
      composite = { ...fxDetail(scoredComposite, ctx), members: chosen.map(c => c.e.label) };
    }
  }
  // Correlation of the top factors' direction-adjusted in-sample vectors: how much of the list is the same idea.
  const corrSet = top.slice(0, 10),
    corrVectors = corrSet.map(signedIS),
    corr = corrVectors.map(a => corrVectors.map(b => fxPearson(a, b)));
  const lastT = i => rows[idx[i]].t;
  return {
    frame,
    horizon: h,
    scope,
    fallback,
    prims: use.map(({ key, label, group, desc }) => ({ key, label, group, desc })),
    candidates: scored.length,
    bars: idx.length,
    isBars: split,
    oosBars: idx.length - split,
    range: { start: lastT(0), split: lastT(split), end: lastT(idx.length - 1) },
    noise,
    counts: {
      aboveNoise: scored.filter(e => Math.abs(e.isIC) >= noise).length,
      robust: scored.filter(e => e.verdict[1] === 'good').length,
    },
    top: top.map(({ x, ...rest }) => rest),
    composite: composite && (({ x, ...rest }) => rest)(composite),
    corr,
    corrLabels: corrSet.map(e => e.label),
    chosen: chosen.map(c => c.e.label),
  };
}

/* ---------- decision signal ---------- */
// The dashboard-level signal reads the composite factor of several frames, but only trusts a frame whose composite
// cleared the noise line in-sample AND kept its edge out of sample. Everything else is reported, not traded.
const FX_DECISION_FRAMES = ['15m', '1h', '4h'];
const FX_DECISION_HORIZON = 3;
// Futures history stops at ~500 points, which makes the multiple-testing line far too high to ever clear. The decision
// therefore uses kline factors only, on a much longer sample; the factor panel still shows the futures factors.
const FX_DECISION_BARS = 5000;
const FX_DECISION_MIN_T = 1.5; // out-of-sample IC t-stat a frame needs before its reading counts
function fxFrameStatus(result) {
  const c = result?.composite;
  if (!result) return { status: '数据不足', tone: 'muted', valid: false };
  if (!c) return { status: '无显著因子', tone: 'muted', valid: false };
  if (c.signal === null || c.signal === undefined) return { status: '无当前读数', tone: 'muted', valid: false };
  if (c.verdict[1] === 'bad') return { status: '样本外失效', tone: 'bad', valid: false };
  if (c.verdict[1] !== 'good') return { status: '样本外衰减', tone: 'neutral', valid: false };
  if (c.oosT < FX_DECISION_MIN_T) return { status: '样本外不显著', tone: 'neutral', valid: false };
  return { status: '有效', tone: 'good', valid: true };
}
// entries: [{ frame, result?, error? }] → overall decision plus one row per frame
function fxDecision(entries) {
  const frames = entries.map(({ frame, result, error }) => {
    const c = result?.composite;
    return {
      frame,
      ...fxFrameStatus(result),
      error: error || null,
      signal: c ? c.signal : null,
      oosIC: c ? c.oosIC : null,
      oosT: c ? c.oosT : null,
      members: c ? c.members : [],
      scope: result?.scope || null,
      bars: result?.bars ?? null,
      noise: result?.noise ?? null,
    };
  });
  const valid = frames.filter(f => f.valid),
    names = list => list.map(f => f.frame).join('、');
  if (!valid.length)
    return {
      key: 'neutral',
      label: '观望',
      score: null,
      frames,
      reason: `${names(frames)} 都没有通过样本外验证的因子组合：手头数据对未来 ${FX_DECISION_HORIZON} 根收益没有超出运气的预测力，不给方向。`,
    };
  const weight = valid.reduce((sum, f) => sum + Math.abs(f.oosIC), 0),
    score = valid.reduce((sum, f) => sum + Math.abs(f.oosIC) * f.signal, 0) / weight,
    sides = new Set(valid.filter(f => Math.abs(f.signal) > 0.15).map(f => Math.sign(f.signal)));
  if (sides.size > 1)
    return {
      key: 'neutral',
      label: '分歧 · 观望',
      score,
      frames,
      reason: `${names(valid)} 的有效因子方向相反，互相抵消，等待一致。`,
    };
  const [key, label] =
    score >= 0.5 ? ['bull', '做多'] : score >= 0.2 ? ['bull', '偏多'] : score <= -0.5 ? ['bear', '做空'] : score <= -0.2 ? ['bear', '偏空'] : ['neutral', '观望'];
  return {
    key,
    label,
    score,
    frames,
    reason: `${names(valid)} 的合成因子通过样本外验证（按样本外 IC 加权）${key === 'neutral' ? '，但当前读数接近零' : ''}。`,
  };
}

/* ---------- UI ---------- */
const fx = {
  scope: 'all',
  horizon: 3,
  ops: { add: true, sub: true, mul: true, div: true },
  cache: new Map(),
  result: null,
  selected: 0,
  token: 0,
  timer: null,
  key: null,
};
async function fxLoadData(symbol, frame, force, bars = FX_BT.BACKTEST_BARS, withDeriv = true) {
  const key = `${symbol}:${frame}`,
    cacheKey = `${key}:${bars}:${withDeriv ? 'd' : 'k'}`,
    hit = fx.cache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at <= 300000) return hit;
  const period = FX_BT.OI_PERIOD[frame],
    series = name => `${FDAPI}/${name}?symbol=${symbol}&period=${period}&limit=500`,
    grab = url => (withDeriv ? getJSON(url).catch(() => []) : Promise.resolve([])),
    useLive = !force && bars === FX_BT.BACKTEST_BARS && state.candlesKey === key && state.candles.length >= 300;
  const [rows, oi, ls, top, taker, basis, funding] = await Promise.all([
    useLive ? Promise.resolve(state.candles.slice()) : fetchKlines(symbol, frame, bars),
    grab(series('openInterestHist')),
    grab(series('globalLongShortAccountRatio')),
    grab(series('topLongShortPositionRatio')),
    grab(series('takerlongshortRatio')),
    grab(`${FDAPI}/basis?pair=${symbol}&contractType=PERPETUAL&period=${period}&limit=500`),
    grab(`${FAPI}/fundingRate?symbol=${symbol}&limit=500`),
  ]);
  const list = (v, map) => (Array.isArray(v) ? v.map(map).sort((a, b) => a.t - b.t) : []);
  const data = {
    rows,
    at: Date.now(),
    deriv: {
      period,
      oi: list(oi, r => ({ t: +r.timestamp, oi: +r.sumOpenInterest, oiv: +r.sumOpenInterestValue })),
      lsAcct: list(ls, r => ({ t: +r.timestamp, v: +r.longShortRatio })),
      lsTop: list(top, r => ({ t: +r.timestamp, v: +r.longShortRatio })),
      takerF: list(taker, r => ({ t: +r.timestamp, v: +r.buySellRatio })),
      basis: list(basis, r => ({ t: +r.timestamp, v: +r.basis / +r.indexPrice })),
      funding: list(funding, r => ({ t: +r.fundingTime, v: +r.fundingRate })),
    },
  };
  fx.cache.set(cacheKey, data);
  return data;
}
async function runFactorLab(force = false) {
  const token = ++fx.token,
    symbol = state.symbol,
    frame = state.frame;
  $('factorStatus').textContent = '拉取数据…';
  try {
    const data = await fxLoadData(symbol, frame, force);
    if (token !== fx.token) return;
    $('factorStatus').textContent = '计算中…';
    await new Promise(r => setTimeout(r, 30)); // let the status paint before the synchronous scan
    const result = fxAnalyze(data.rows, data.deriv, frame, {
      horizon: fx.horizon,
      scope: fx.scope,
      ops: fx.ops,
      slippage: FX_BT.slippageFor(symbol),
    });
    if (token !== fx.token) return;
    fx.result = { ...result, symbol };
    fx.key = `${symbol}:${frame}`;
    fx.selected = 0;
    $('factorStatus').textContent = `${symbol.replace('USDT', '')} · ${frame} · 已更新 ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    if (token !== fx.token) return;
    console.warn('factor lab', error);
    fx.result = null;
    fx.key = `${symbol}:${frame}`;
    $('factorStatus').textContent = `无法分析：${error.message}`;
  }
  renderFactorLab();
}
// Called whenever the main chart loads candles; only reruns when the symbol or frame actually changed.
function scheduleFactorLab(delay = 700) {
  if (fx.key === `${state.symbol}:${state.frame}`) return;
  clearTimeout(fx.timer);
  fx.timer = setTimeout(() => runFactorLab(false), delay);
}
function loadFactorLabNow() {
  clearTimeout(fx.timer);
  runFactorLab(true);
}
const fxIc = v => `${v >= 0 ? '+' : ''}${v.toFixed(3)}`;
const fxPct = v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const fxDate = t => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
function fxSignalHtml(s) {
  if (s === null || s === undefined) return '<span class="fx-sig flat">--</span>';
  const tone = s > 0.15 ? 'long' : s < -0.15 ? 'short' : 'flat',
    word = tone === 'long' ? '多' : tone === 'short' ? '空' : '中性';
  return `<span class="fx-sig ${tone}">${word} ${s >= 0 ? '+' : ''}${s.toFixed(2)}</span>`;
}
function renderFactorLab() {
  const r = fx.result;
  if (!r) {
    ['factorSummary', 'factorPrims', 'factorDetailStats', 'factorQuintiles', 'factorCorr', 'factorComposite'].forEach(
      id => ($(id).innerHTML = ''),
    );
    $('factorTable').innerHTML = `<tr><td colspan="9" class="muted">${escapeHtml($('factorStatus').textContent)}</td></tr>`;
    $('factorDetailTitle').textContent = '--';
    $('factorDetailDesc').textContent = '';
    setupCanvas('factorEquity', 170).context.clearRect(0, 0, 9999, 999);
    return;
  }
  const comp = r.composite;
  $('factorSummary').innerHTML = [
    ['候选因子', `${r.candidates}`, `${r.prims.length} 个原语 · 两两 ${Object.keys(fx.ops).filter(k => fx.ops[k]).map(k => FX_OP_SYMBOL[k]).join(' ')}`],
    ['样本', `${r.isBars} / ${r.oosBars}`, `样本内 ${fxDate(r.range.start)} 起 · 样本外 ${fxDate(r.range.split)} 起`],
    ['噪声线 |RankIC|', r.noise.toFixed(3), `${r.counts.aboveNoise} 个因子在样本内越过`],
    ['样本外稳健', `${r.counts.robust}`, '越过噪声线且样本外保持 ≥ 一半 IC'],
    [
      '合成因子当前',
      comp ? fxSignalHtml(comp.signal) : '--',
      comp ? `样本外 RankIC ${fxIc(comp.oosIC)} · ${comp.members.length} 个成分` : '没有因子越过噪声线，不合成',
    ],
  ]
    .map(([k, v, s]) => `<div><small>${k}</small><strong>${v}</strong><span>${s}</span></div>`)
    .join('');
  $('factorPrims').innerHTML =
    (r.fallback ? `<span class="fx-warn">已退回仅 K 线：${escapeHtml(r.fallback)}</span>` : '') +
    r.prims.map(p => `<span class="fx-prim ${p.group}" title="${escapeHtml(p.desc)}">${escapeHtml(p.label)}</span>`).join('');
  $('factorTable').innerHTML = r.top
    .map(
      (e, i) =>
        `<tr data-index="${i}" class="${i === fx.selected ? 'active' : ''}"><td>${i + 1}</td><td class="fx-expr" title="${escapeHtml(e.desc)}">${escapeHtml(e.label)}</td><td>${e.dir > 0 ? '正向' : '反向'}</td><td>${fxIc(e.isIC)}</td><td class="${e.dir * e.oosIC > 0 ? 'pos' : 'neg'}">${fxIc(e.oosIC)}</td><td>${e.icir.toFixed(2)}</td><td>${e.backtest.oos ? `${fxPct(e.backtest.oos.returnPct)} <small>持有 ${fxPct(e.backtest.oos.holdPct)}</small>` : '--'}</td><td>${fxSignalHtml(e.signal)}</td><td><span class="verdict ${e.verdict[1]}">${e.verdict[0]}</span></td></tr>`,
    )
    .join('');
  document.querySelectorAll('#factorTable tr[data-index]').forEach(
    tr =>
      (tr.onclick = () => {
        fx.selected = +tr.dataset.index;
        document.querySelectorAll('#factorTable tr').forEach(row => row.classList.toggle('active', row === tr));
        renderFactorDetail();
      }),
  );
  renderFactorDetail();
  renderFactorCorr();
  renderFactorComposite();
}
function fxSelectedFactor() {
  const r = fx.result;
  return fx.selected === 'composite' ? r.composite : r.top[fx.selected];
}
function renderFactorDetail() {
  const e = fxSelectedFactor();
  if (!e) return;
  const bt = e.backtest,
    row = (k, a, b) => `<div><small>${k}</small><b>${a}</b><b>${b}</b></div>`;
  $('factorDetailTitle').textContent = e.label;
  $('factorDetailDesc').textContent = `${e.desc} · ${e.dir > 0 ? '值越高越看多' : '值越高越看空'}`;
  $('factorDetailStats').innerHTML =
    `<div class="fx-stat-head"><small></small><span>样本内</span><span>样本外</span></div>` +
    row('RankIC', fxIc(e.isIC), `${fxIc(e.oosIC)} <em>t ${e.oosT.toFixed(1)}</em>`) +
    row('多空收益', bt.is ? fxPct(bt.is.returnPct) : '--', bt.oos ? fxPct(bt.oos.returnPct) : '--') +
    row('同期持有', bt.is ? fxPct(bt.is.holdPct) : '--', bt.oos ? fxPct(bt.oos.holdPct) : '--') +
    row('最大回撤', bt.is ? `-${bt.is.maxDrawdown.toFixed(1)}%` : '--', bt.oos ? `-${bt.oos.maxDrawdown.toFixed(1)}%` : '--') +
    row('逐根胜率', bt.is ? `${bt.is.hitRate.toFixed(0)}%` : '--', bt.oos ? `${bt.oos.hitRate.toFixed(0)}%` : '--') +
    row('每根换手', bt.is ? bt.is.turnover.toFixed(3) : '--', bt.oos ? bt.oos.turnover.toFixed(3) : '--');
  drawFactorEquity(bt);
  renderFactorQuintiles(e);
}
function drawFactorEquity(bt) {
  const { context: ctx, width, height } = setupCanvas('factorEquity', 170),
    curve = bt.curve,
    pad = { l: 44, r: 78, t: 12, b: 20 };
  ctx.clearRect(0, 0, width, height);
  if (curve.length < 2) return;
  const values = curve.flatMap(p => [p.eq, p.hold]),
    min = Math.min(...values, 1),
    max = Math.max(...values, 1),
    range = max - min || 1,
    x = i => pad.l + (i * (width - pad.l - pad.r)) / (curve.length - 1),
    y = v => pad.t + ((max - v) / range) * (height - pad.t - pad.b);
  // out-of-sample region
  if (bt.oosIndex > 0) {
    ctx.fillStyle = 'rgba(88, 184, 255, 0.06)';
    ctx.fillRect(x(bt.oosIndex), pad.t, width - pad.r - x(bt.oosIndex), height - pad.t - pad.b);
    ctx.fillStyle = '#7893ad';
    ctx.font = '9px DM Mono';
    ctx.fillText('样本外', x(bt.oosIndex) + 5, pad.t + 10);
  }
  // recessive grid: baseline 1.0 plus min/max
  ctx.strokeStyle = '#17334f';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#7893ad';
  ctx.font = '9px DM Mono';
  [min, 1, max].forEach(v => {
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(width - pad.r, y(v));
    ctx.stroke();
    ctx.fillText(fxPct((v - 1) * 100), 2, y(v) + 3);
  });
  ctx.setLineDash([4, 3]);
  drawQuantLine(ctx, curve.map(p => p.hold), x, y, '#7893ad', 1.2);
  ctx.setLineDash([]);
  drawQuantLine(ctx, curve.map(p => p.eq), x, y, '#58b8ff', 2);
  // direct end labels in text ink
  const end = curve.at(-1);
  ctx.fillStyle = '#e8f2fb';
  ctx.fillText(`因子 ${fxPct((end.eq - 1) * 100)}`, width - pad.r + 4, y(end.eq) + 3);
  ctx.fillStyle = '#9fb7ca';
  ctx.fillText(`持有 ${fxPct((end.hold - 1) * 100)}`, width - pad.r + 4, y(end.hold) + (Math.abs(y(end.hold) - y(end.eq)) < 11 ? 12 : 3));
  fx.chart = { curve, x, pad, width, height, y };
}
function factorChartHover(event) {
  const chart = fx.chart,
    tip = $('factorTip');
  if (!chart) return;
  const box = $('factorEquity').getBoundingClientRect(),
    px = event.clientX - box.left,
    i = Math.round(((px - chart.pad.l) / (chart.width - chart.pad.l - chart.pad.r)) * (chart.curve.length - 1));
  if (i < 0 || i >= chart.curve.length) return factorChartLeave();
  const p = chart.curve[i];
  drawFactorEquity(fxSelectedFactor().backtest);
  const ctx = $('factorEquity').getContext('2d');
  ctx.strokeStyle = '#3a5b7c';
  ctx.beginPath();
  ctx.moveTo(chart.x(i), chart.pad.t);
  ctx.lineTo(chart.x(i), chart.height - chart.pad.b);
  ctx.stroke();
  tip.hidden = false;
  tip.innerHTML = `<b>${fxDate(p.t)}</b><span><i class="sw strat"></i>因子 ${fxPct((p.eq - 1) * 100)}</span><span><i class="sw hold"></i>持有 ${fxPct((p.hold - 1) * 100)}</span>`;
  tip.style.left = `${Math.min(chart.x(i) + 10, chart.width - 130)}px`;
}
function factorChartLeave() {
  $('factorTip').hidden = true;
  const e = fx.result && fxSelectedFactor();
  if (e) drawFactorEquity(e.backtest);
}
function renderFactorQuintiles(e) {
  const all = e.quintIS.concat(e.quintOOS).filter(Number.isFinite),
    maxAbs = Math.max(...all.map(Math.abs), 1e-9),
    bar = (v, cls) => {
      if (!Number.isFinite(v)) return `<i class="${cls}" style="width:0"></i>`;
      const w = (Math.abs(v) / maxAbs) * 50;
      return `<i class="${cls}" style="${v >= 0 ? `left:50%` : `left:${50 - w}%`};width:${w}%"></i>`;
    },
    fmtBp = v => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}` : '--');
  $('factorQuintiles').innerHTML = e.quintIS
    .map(
      (v, k) =>
        `<div class="fq-row" title="Q${k + 1}：样本内 ${fmtBp(v)} bp · 样本外 ${fmtBp(e.quintOOS[k])} bp（未来 ${fx.result.horizon} 根平均收益）"><span>Q${k + 1}</span><div class="fq-track">${bar(v, 'is')}${bar(e.quintOOS[k], 'oos')}</div><b>${fmtBp(v)} / ${fmtBp(e.quintOOS[k])}</b></div>`,
    )
    .join('');
}
function renderFactorCorr() {
  const r = fx.result,
    n = r.corr.length;
  if (!n) return ($('factorCorr').innerHTML = '');
  const star = label => (r.chosen.includes(label) ? '★' : '');
  let html = `<div class="fc-grid" style="grid-template-columns: 28px repeat(${n}, minmax(0, 1fr))"><div></div>`;
  html += r.corrLabels.map((l, i) => `<div class="fc-axis" title="${escapeHtml(l)}">${i + 1}${star(l)}</div>`).join('');
  r.corr.forEach((row, i) => {
    html += `<div class="fc-axis" title="${escapeHtml(r.corrLabels[i])}">${i + 1}${star(r.corrLabels[i])}</div>`;
    row.forEach((v, j) => {
      const val = Number.isFinite(v) ? v : 0;
      html += `<div class="fc-cell" style="background:${heatColor(val, 1, true)}" title="#${i + 1} ${escapeHtml(r.corrLabels[i])}\n#${j + 1} ${escapeHtml(r.corrLabels[j])}\nρ = ${val.toFixed(2)}">${i === j ? '' : val.toFixed(1)}</div>`;
    });
  });
  $('factorCorr').innerHTML = `${html}</div><div class="heat-legend fc-legend"><span>负相关 −1</span><i></i><span>0</span><i class="pos"></i><span>+1 同一类信息</span></div>`;
}
function renderFactorComposite() {
  const r = fx.result,
    c = r.composite,
    box = $('factorComposite');
  if (!c) {
    box.innerHTML =
      '<b>合成因子</b><p>没有任何候选在样本内越过噪声线，说明在当前标的与周期上，这些数据的组合对未来收益没有超出运气的解释力。换周期或预测周期再看，不要硬选排名第一的。</p>';
    return;
  }
  const bt = c.backtest;
  box.innerHTML =
    `<b>合成因子 <span class="verdict ${c.verdict[1]}">${c.verdict[0]}</span></b>` +
    `<p class="fx-members">${c.members.map((m, i) => `<span>${i + 1}. ${escapeHtml(m)}</span>`).join('')}</p>` +
    `<div class="fx-comp-grid"><div><small>样本内 RankIC</small><strong>${fxIc(c.isIC)}</strong></div><div><small>样本外 RankIC</small><strong class="${c.oosIC > 0 ? 'pos' : 'neg'}">${fxIc(c.oosIC)}</strong></div>` +
    `<div><small>样本外多空</small><strong>${bt.oos ? fxPct(bt.oos.returnPct) : '--'}</strong></div><div><small>样本外持有</small><strong>${bt.oos ? fxPct(bt.oos.holdPct) : '--'}</strong></div>` +
    `<div><small>当前信号</small><strong>${fxSignalHtml(c.signal)}</strong></div><div><small>样本外最大回撤</small><strong>${bt.oos ? `-${bt.oos.maxDrawdown.toFixed(1)}%` : '--'}</strong></div></div>` +
    `<button id="factorShowComposite">在左侧图表查看合成因子</button>`;
  $('factorShowComposite').onclick = () => {
    fx.selected = 'composite';
    document.querySelectorAll('#factorTable tr').forEach(row => row.classList.remove('active'));
    renderFactorDetail();
  };
}
function initFactorLab() {
  const segment = (id, apply) =>
    document.querySelectorAll(`#${id} button`).forEach(
      button =>
        (button.onclick = () => {
          if (apply(button) === false) return;
          runFactorLab(false);
        }),
    );
  segment('factorScope', button => {
    fx.scope = button.dataset.scope;
    document.querySelectorAll('#factorScope button').forEach(b => b.classList.toggle('active', b === button));
  });
  segment('factorOps', button => {
    const op = button.dataset.op;
    fx.ops[op] = !fx.ops[op];
    button.classList.toggle('active', fx.ops[op]);
  });
  $('factorHorizon').onchange = event => {
    fx.horizon = +event.target.value;
    runFactorLab(false);
  };
  $('factorRefresh').onclick = loadFactorLabNow;
  $('factorEquity').addEventListener('mousemove', factorChartHover);
  $('factorEquity').addEventListener('mouseleave', factorChartLeave);
  addEventListener('resize', () => fx.result && renderFactorDetail());
  renderFactorLab();
}

/* ---------- decision strip ---------- */
const fxd = { token: 0, timer: null, decision: null, symbol: null, lastKey: null, at: null };
async function runFactorDecision() {
  const token = ++fxd.token,
    symbol = state.symbol,
    entries = [];
  $('fxdMeta').textContent = `正在扫描 ${FX_DECISION_FRAMES.join(' / ')}…`;
  for (const frame of FX_DECISION_FRAMES) {
    try {
      const data = await fxLoadData(symbol, frame, false, FX_DECISION_BARS, false);
      if (token !== fxd.token) return;
      await new Promise(r => setTimeout(r, 0)); // keep the page responsive between frames
      entries.push({
        frame,
        result: fxAnalyze(data.rows, data.deriv, frame, {
          horizon: FX_DECISION_HORIZON,
          scope: 'kline',
          slippage: FX_BT.slippageFor(symbol),
        }),
      });
    } catch (error) {
      entries.push({ frame, error: error.message });
    }
    if (token !== fxd.token) return;
  }
  const decision = fxDecision(entries),
    asset = symbol.replace('USDT', '');
  // Alert only on a change within the same symbol, not when the user switches assets.
  if (fxd.symbol === symbol && fxd.lastKey && fxd.lastKey !== `${decision.key}:${decision.label}`)
    addAlert(decision.key, `${asset} 因子决策信号 → ${decision.label}${decision.score === null ? '' : `（${decision.score >= 0 ? '+' : ''}${decision.score.toFixed(2)}）`}`);
  Object.assign(fxd, { decision, symbol, lastKey: `${decision.key}:${decision.label}`, at: new Date() });
  renderFactorDecision();
}
function scheduleFactorDecision(delay = 2500) {
  clearTimeout(fxd.timer);
  fxd.timer = setTimeout(runFactorDecision, delay);
}
function renderFactorDecision() {
  const d = fxd.decision;
  if (!d) return;
  const tone = { bull: 'var(--green)', bear: 'var(--red)', neutral: 'var(--amber)' }[d.key];
  $('fxdLabel').textContent = d.label;
  $('fxdLabel').style.color = tone;
  $('fxdScore').textContent = d.score === null ? '无有效周期' : `${d.score >= 0 ? '+' : ''}${d.score.toFixed(2)} / ±1`;
  $('fxdReason').textContent = d.reason;
  $('fxdMeta').textContent = `${fxd.symbol.replace('USDT', '')} · 仅 K 线因子 · 每周期最多 ${FX_DECISION_BARS} 根 · 预测未来 ${FX_DECISION_HORIZON} 根 · ${fxd.at.toLocaleTimeString()} 更新 · 每 15 分钟重算`;
  $('fxdFrames').innerHTML = d.frames
    .map(f => {
      const s = f.signal,
        width = s === null ? 0 : Math.abs(s) * 50,
        meter =
          s === null
            ? ''
            : `<i class="${s >= 0 ? 'long' : 'short'}${f.valid ? '' : ' ghost'}" style="left:${s >= 0 ? 50 : 50 - width}%;width:${width}%"></i>`,
        detail = f.error
          ? escapeHtml(f.error)
          : f.oosIC === null
            ? `噪声线 ${f.noise === null ? '--' : f.noise.toFixed(3)} · ${f.bars ?? '--'} 根`
            : `样本外 IC ${fxIc(f.oosIC)} · t ${f.oosT.toFixed(1)} · ${f.members.length} 因子 · ${f.bars} 根`,
        title = f.members.length ? `合成成分：\n${f.members.join('\n')}` : '点击切换主图周期，在下方因子板块查看明细';
      return `<button class="fxd-frame${f.valid ? ' valid' : ''}" data-frame="${f.frame}" title="${escapeHtml(title)}"><div><b>${f.frame}</b><span class="verdict ${f.tone}">${f.status}</span></div><div class="fxd-meter">${meter}</div><div class="fxd-read">${fxSignalHtml(s)}<small>${detail}</small></div></button>`;
    })
    .join('');
  document.querySelectorAll('.fxd-frame').forEach(
    button =>
      (button.onclick = () => {
        state.frame = button.dataset.frame;
        document.querySelectorAll('.timeframes button').forEach(b => b.classList.toggle('active', b.textContent === state.frame));
        loadCandles();
        connectSocket();
        $('factorLab').scrollIntoView();
      }),
  );
}
function initFactorDecision() {
  scheduleFactorDecision(4000); // let the main chart load first
  setInterval(runFactorDecision, 15 * 60000);
}

if (typeof module !== 'undefined' && typeof window === 'undefined')
  module.exports = {
    FX_PRIMS,
    fxRanks,
    fxSpearman,
    fxRollZ,
    fxRollRank,
    fxAlign,
    fxPrimitives,
    fxSpecs,
    fxValue,
    fxInvNorm,
    fxAnalyze,
    fxDecision,
    FX_DECISION_MIN_T,
    FX_DECISION_FRAMES,
    FX_DECISION_HORIZON,
  };
