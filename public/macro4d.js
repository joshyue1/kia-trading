// 4D telemetry for Bluetraders — Binance only.
//   01 OI (Binance USD-M) + 24h change + account long/short split
//   02 Perp basis (Binance basis endpoint) + annualised funding + next settlement
//   03 Leverage crowding: OI / 24h futures turnover, OI z-score (Binance OI history)
//   04 Taker net flow: perp takerlongshortRatio + spot kline taker-buy volume, live tick CVD
// All requests go through the server relay (/bapi, /bstream), so visitors never need direct Binance access.
// Loaded before app.js; everything here runs lazily after app.js defines `state`, `$`, `getJSON` etc.

const macro = {
  oi: null, // { usd, coins, change24h, z, longAccount }
  basis: null, // { rate, mark, index, funding, intervalHours, nextFunding }
  turnover: null, // 24h futures quote volume
  flow: null, // { perp, spot, net, lastHour }
  frameOI: null, // { symbol, frame, points }
  cvd: 0,
  tickStream: null,
  lastTickPaint: 0,
  fundingIntervals: null,
};

/* ---------- helpers ---------- */
function usd(n, digits = 1) {
  if (!Number.isFinite(n)) return '--';
  const a = Math.abs(n),
    sign = n < 0 ? '-' : '';
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(digits)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(digits)}K`;
  return `${sign}$${a.toFixed(0)}`;
}
function signedUsd(n) {
  return Number.isFinite(n) ? `${n >= 0 ? '+' : ''}${usd(n)}` : '--';
}
function signedPct(n, d = 2) {
  return Number.isFinite(n) ? `${n >= 0 ? '+' : ''}${fmt(n, d)}%` : '--';
}
function baseAsset() {
  return state.symbol.replace('USDT', '');
}

/* ---------- loaders ---------- */
async function loadFundingIntervals() {
  if (macro.fundingIntervals) return;
  const rows = await getJSON(`${FAPI}/fundingInfo`);
  macro.fundingIntervals = Object.fromEntries(rows.map(r => [r.symbol, +r.fundingIntervalHours]));
}
async function loadMacroTelemetry() {
  const symbol = state.symbol;
  const [oi, premium, ticker, oiHist, account, basis, perpFlow, spotFlow] = await Promise.allSettled([
    getJSON(`${FAPI}/openInterest?symbol=${symbol}`),
    getJSON(`${FAPI}/premiumIndex?symbol=${symbol}`),
    getJSON(`${FAPI}/ticker/24hr?symbol=${symbol}`),
    getJSON(`${FDAPI}/openInterestHist?symbol=${symbol}&period=1h&limit=500`),
    getJSON(`${FDAPI}/globalLongShortAccountRatio?symbol=${symbol}&period=5m&limit=1`),
    getJSON(`${FDAPI}/basis?pair=${symbol}&contractType=PERPETUAL&period=5m&limit=1`),
    getJSON(`${FDAPI}/takerlongshortRatio?symbol=${symbol}&period=1h&limit=24`),
    getJSON(`${API}/klines?symbol=${symbol}&interval=1h&limit=24`),
    loadFundingIntervals(),
  ]);
  if (symbol !== state.symbol) return;
  const ok = r => r.status === 'fulfilled';
  const mark = ok(premium) ? +premium.value.markPrice : +(state.ticker[symbol]?.lastPrice || 0);
  if (ok(oi) && mark) {
    const coins = +oi.value.openInterest,
      hist = ok(oiHist) ? oiHist.value : [];
    const series = hist.map(r => +r.sumOpenInterest),
      values = hist.map(r => +r.sumOpenInterestValue);
    macro.oi = {
      usd: coins * mark,
      coins,
      change24h: values.length > 25 ? (values.at(-1) / values.at(-25) - 1) * 100 : null,
      z: series.length >= 30 ? zScore(series, series.length - 1, 168) : null,
      longAccount: ok(account) && account.value[0] ? +account.value[0].longAccount : null,
    };
  }
  if (ok(ticker)) macro.turnover = +ticker.value.quoteVolume;
  if (ok(premium)) {
    const b = ok(basis) && basis.value[0];
    macro.basis = {
      // Binance rounds basisRate to 4 decimals, so derive it from basis / indexPrice instead.
      rate: b ? (+b.basis / +b.indexPrice) * 100 : (+premium.value.markPrice / +premium.value.indexPrice - 1) * 100,
      mark,
      index: +premium.value.indexPrice,
      funding: +premium.value.lastFundingRate,
      intervalHours: macro.fundingIntervals?.[symbol] || 8,
      nextFunding: +premium.value.nextFundingTime,
    };
  }
  const price = mark || state.candles.at(-1)?.c || 0;
  const perpRows = ok(perpFlow) ? perpFlow.value : [],
    spotRows = ok(spotFlow) ? spotFlow.value : [];
  const perpNet = perpRows.length && price ? perpRows.reduce((s, r) => s + (+r.buyVol - +r.sellVol), 0) * price : null;
  const spotNet = spotRows.length ? spotRows.reduce((s, r) => s + (2 * +r[10] - +r[7]), 0) : null;
  const lastPerp = perpRows.at(-1),
    lastSpot = spotRows.at(-1);
  macro.flow = {
    perp: perpNet,
    spot: spotNet,
    net: (perpNet ?? 0) + (spotNet ?? 0),
    lastHour:
      (lastPerp && price ? (+lastPerp.buyVol - +lastPerp.sellVol) * price : 0) +
      (lastSpot ? 2 * +lastSpot[10] - +lastSpot[7] : 0),
  };
  render4DKpis();
  $('diagnosticSync').textContent = `最后全量同步 ${new Date().toLocaleTimeString()}`;
}
async function loadFrameDerivatives() {
  const symbol = state.symbol,
    frame = state.frame,
    points = await fetchOIPoints(symbol, frame);
  if (symbol !== state.symbol || frame !== state.frame) return;
  macro.frameOI = { symbol, frame, points };
  updateQuantWorkbench();
}
function currentOIPoints() {
  return macro.frameOI?.symbol === state.symbol && macro.frameOI.frame === state.frame ? macro.frameOI.points : [];
}

/* ---------- live tick CVD (server-relayed Binance aggTrade, 250 ms buckets) ---------- */
// Some proxies (e.g. Cloudflare quick tunnels) don't pass Server-Sent Events. If no event arrives
// within 8 s, fall back to polling recent aggTrades through the REST relay every 2 s.
function paintTick(price) {
  const now = performance.now();
  if (now - macro.lastTickPaint < 200) return;
  macro.lastTickPaint = now;
  $('liveSpotPill').textContent = `${baseAsset()} $${fmt(price, price > 1000 ? 2 : price > 1 ? 3 : 5)}`;
  $('liveCvdPill').textContent = `Tick CVD ${signedUsd(macro.cvd)}`;
  $('liveCvdPill').className = `live-chip ${macro.cvd >= 0 ? 'up' : 'down'}`;
}
function stopTickFeed() {
  macro.tickStream?.close();
  macro.tickStream = null;
  clearInterval(macro.tickPoll);
  macro.tickPoll = null;
  clearTimeout(macro.tickWatchdog);
}
function startTickPolling(symbol) {
  stopTickFeed();
  let lastId = null;
  const poll = async () => {
    try {
      const trades = await getJSON(`${FAPI}/aggTrades?symbol=${symbol}&limit=500`);
      if (symbol !== state.symbol || !trades.length) return;
      const fresh = lastId === null ? trades.slice(-50) : trades.filter(t => t.a > lastId);
      lastId = trades.at(-1).a;
      fresh.forEach(t => {
        macro.cvd += (t.m ? -1 : 1) * +t.p * +t.q;
      });
      setDiagnostic('tick', 'online', '2s', `Binance 永续 aggTrade 轮询 · ${symbol}（当前网络不支持推送）`);
      macro.lastTickPaint = 0;
      paintTick(+trades.at(-1).p);
    } catch {
      /* getJSON already marked the diagnostic offline */
    }
  };
  poll();
  macro.tickPoll = setInterval(poll, 2000);
}
function connectTickFeed() {
  stopTickFeed();
  macro.cvd = 0;
  const symbol = state.symbol,
    started = performance.now();
  const stream = new EventSource(`/bstream/trades?symbol=${symbol}`);
  macro.tickStream = stream;
  let first = true;
  macro.tickWatchdog = setTimeout(() => {
    if (first && symbol === state.symbol) startTickPolling(symbol);
  }, 8000);
  stream.onmessage = e => {
    if (symbol !== state.symbol) return;
    const t = JSON.parse(e.data);
    if (first) {
      first = false;
      clearTimeout(macro.tickWatchdog);
      setDiagnostic(
        'tick',
        'online',
        `${Math.round(performance.now() - started)}ms`,
        `${t.src === 'binance-spot' ? 'Binance 现货' : 'Binance 永续'} aggTrade · ${symbol}`,
      );
    }
    macro.cvd += t.b - t.s;
    paintTick(t.p);
  };
  stream.onerror = () => {
    if (!first) setDiagnostic('tick', 'offline', 'ERR', '逐笔推送中断，浏览器会自动重连');
  };
}

/* ---------- 4D KPI ribbon ---------- */
function setBadge(id, text, tone) {
  const el = $(id);
  el.textContent = text;
  el.className = `k4-badge ${tone}`;
}
function render4DKpis() {
  const asset = baseAsset(),
    oi = macro.oi,
    b = macro.basis,
    cap = state.quantParams.levCap;
  // 01 OI
  if (oi) {
    $('k4OiUsd').textContent = usd(oi.usd, 2);
    $('k4OiNative').textContent = `${compact(oi.coins)} ${asset}`;
    if (Number.isFinite(oi.change24h))
      setBadge('k4OiChg', `24H ${signedPct(oi.change24h)}`, oi.change24h >= 0 ? 'up' : 'down');
    if (Number.isFinite(oi.longAccount)) {
      const long = oi.longAccount * 100;
      $('k4OiLabels').innerHTML = `<span>多头账户 ${fmt(long, 1)}%</span><span>空头账户 ${fmt(100 - long, 1)}%</span>`;
      $('k4OiBar').innerHTML =
        `<i class="v-long" style="width:${long}%"></i><i class="v-short" style="width:${100 - long}%"></i>`;
    }
  }
  // 02 basis + funding
  if (b) {
    const annual = b.funding * (24 / b.intervalHours) * 365 * 100;
    $('k4Basis').textContent = signedPct(b.rate, 3);
    $('k4BasisSub').textContent =
      `标记 ${fmt(b.mark, b.mark > 1000 ? 1 : 4)} · 指数 ${fmt(b.index, b.index > 1000 ? 1 : 4)}`;
    setBadge('k4BasisTag', b.rate >= 0 ? '永续升水' : '永续贴水', b.rate >= 0 ? 'up' : 'down');
    $('k4FundingAnnual').textContent =
      `${signedPct(b.funding * 100, 4)} / ${b.intervalHours}h · 年化 ${signedPct(annual, 1)}`;
    $('k4FundingAnnual').style.color = Math.abs(annual) > 30 ? 'var(--k4-gold)' : '';
  }
  // 03 leverage
  if (oi && macro.turnover) $('k4Elr').textContent = (oi.usd / macro.turnover).toFixed(3);
  $('k4Funding').textContent = b ? signedPct(b.funding * 100, 4) : '--';
  $('k4LevCap').textContent = `过热禁开多线 (${cap.toFixed(2)}σ)`;
  if (oi && Number.isFinite(oi.z)) {
    const z = oi.z,
      hot = z > cap;
    setBadge(
      'k4LevZ',
      `OI Z ${z >= 0 ? '+' : ''}${z.toFixed(2)} ${hot ? '过热' : z > 0 ? '可控' : '偏低'}`,
      hot ? 'down' : 'warn',
    );
    $('k4LevFill').style.width = `${Math.min(100, Math.max(4, ((z + 2) / 5) * 100))}%`;
    $('k4LevFill').style.background = hot ? 'var(--k4-red)' : 'linear-gradient(90deg,var(--k4-green),var(--k4-gold))';
    $('k4LevMark').style.left = `${Math.min(100, Math.max(0, ((cap + 2) / 5) * 100))}%`;
  }
  // 04 flow
  const flow = macro.flow;
  if (flow) {
    $('k4Flow').textContent = signedUsd(flow.net);
    $('k4Flow').style.color = flow.net >= 0 ? 'var(--k4-green)' : 'var(--k4-red)';
    setBadge('k4FlowTag', flow.net >= 0 ? '主动净流入' : '主动净流出', flow.net >= 0 ? 'up' : 'down');
    $('k4FlowPerp').textContent = signedUsd(flow.perp);
    $('k4FlowSpot').textContent = signedUsd(flow.spot);
    $('k4FlowHour').textContent = signedUsd(flow.lastHour);
  }
}

/* ---------- diagnostics, clock, pine ---------- */
function renderDiagnostics() {
  const rows = Object.values(state.diagnostics);
  $('diagnosticList').innerHTML = rows
    .map(
      d =>
        `<div class="diagnostic-row"><div><b>${escapeHtml(d.name)}</b><small>${escapeHtml(d.detail)}</small></div><span>${escapeHtml(d.latency)}</span><em class="${d.status}">${d.status.toUpperCase()}</em></div>`,
    )
    .join('');
  const online = rows.filter(d => d.status === 'online').length,
    offline = rows.filter(d => d.status === 'offline').length;
  $('feedStatusDot').className = offline === 0 && online === rows.length ? 'live' : offline ? 'offline' : '';
  $('feedStatusText').textContent = offline
    ? `DEGRADED ${online}/${rows.length}`
    : online === rows.length
      ? `LIVE ${online}/${rows.length}`
      : `CHECKING ${online}/${rows.length}`;
}
function nextBarBoundary(now) {
  const d = new Date(now);
  if (state.frame === '1M') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  if (state.frame === '1w') {
    const day = (d.getUTCDay() + 6) % 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 7);
  }
  const span = FRAME_MS[state.frame];
  return Math.floor(now / span) * span + span;
}
function countdown(ms) {
  const left = Math.max(0, Math.round(ms / 1000)),
    h = Math.floor(left / 3600),
    m = Math.floor((left % 3600) / 60),
    s = left % 60,
    pad = n => String(n).padStart(2, '0');
  return `${h ? `${h}:` : ''}${pad(m)}:${pad(s)}`;
}
function tickClock() {
  const now = Date.now();
  $('liveClock').textContent = new Date(now).toLocaleTimeString(undefined, { hour12: false });
  $('candleCountdown').textContent = `${state.frame} NEXT ${countdown(nextBarBoundary(now) - now)}`;
  if (macro.basis?.nextFunding) $('k4NextFunding').textContent = countdown(macro.basis.nextFunding - now);
}
function generatePineV6() {
  const p = state.quantParams;
  return `//@version=6
strategy("Bluetraders 4D: BB + EMA50/200 + ATR + OI/Flow Gate", overlay = true,
     default_qty_type = strategy.percent_of_equity, default_qty_value = 100,
     initial_capital = 10000, commission_type = strategy.commission.percent,
     commission_value = 0.05, slippage = 1)

// === Inputs (synced from Bluetraders tuning panel) ===
bbPeriod   = input.int(${p.bbPeriod}, "BB Period", minval = 2)
bbStd      = input.float(${p.bbStd.toFixed(1)}, "BB Std Dev", step = 0.1)
volMult    = input.float(${p.volExpansion.toFixed(2)}, "Volatility Expansion Mult", step = 0.05)
trailAtr   = input.float(${p.trailAtr.toFixed(1)}, "ATR Trailing Stop Mult", step = 0.1)
levZCap    = input.float(${p.levCap.toFixed(2)}, "Max OI Z-Score (anti-FOMO)", step = 0.1)
useOI      = input.bool(true, "Use exchange OI feed (<ticker>_OI)")

// === Core indicators ===
[bbMid, bbUp, bbLow] = ta.bb(close, bbPeriod, bbStd)
ema50  = ta.ema(close, 50)
ema200 = ta.ema(close, 200)
atrVal = ta.atr(14)
bbW    = (bbUp - bbLow) / bbMid
volExpand = atrVal >= ta.sma(atrVal, 14) * volMult or bbW >= ta.sma(bbW, 14) * volMult
volumeOk  = volume >= ta.sma(volume, 20) * 0.85

// === 4D gates ===
// Open interest from TradingView's <symbol>_OI series (use a BINANCE:xxxUSDT.P chart). z-score over 50 bars.
oi     = useOI ? request.security(syminfo.tickerid + "_OI", timeframe.period, close, ignore_invalid_symbol = true) : na
oiZ    = (oi - ta.sma(oi, 50)) / ta.stdev(oi, 50)
levOk  = na(oiZ) or oiZ <= levZCap
// TradingView has no taker split; close-location volume delta approximates Binance taker net flow
flow   = ta.ema(volume * ((close - low) - (high - close)) / math.max(high - low, syminfo.mintick), 5)
flowOk = flow > 0

trendOk  = close > ema50 and ema50 > ema200
baseLong = close > ema200 and high > bbUp
longCond = baseLong and trendOk and volExpand and volumeOk and levOk and flowOk

var float hh = na
if longCond and strategy.position_size == 0
    strategy.entry("Long", strategy.long)
    hh := high
if strategy.position_size > 0
    hh := math.max(hh, high)
    overheat = not na(oiZ) and oiZ > levZCap + 0.55 and flow < 0
    if (close < ema200 and low < bbLow) or close < ema50 or close < hh - trailAtr * atrVal or overheat
        strategy.close("Long", comment = overheat ? "De-Lev Exit" : "Trail/Trend Exit")
        hh := na

plot(ema50, "EMA 50", color.orange)
plot(ema200, "EMA 200", color.lime, 2)
u = plot(bbUp, "BB Upper", color.blue)
l = plot(bbLow, "BB Lower", color.blue)
fill(u, l, color.new(color.blue, 92))
plotshape(baseLong and not longCond and strategy.position_size == 0, "Filtered", shape.xcross, location.abovebar, color.orange, size = size.tiny)`;
}

/* ---------- chart interaction ---------- */
function visibleWindow(total) {
  const count = Math.min(total, Math.max(20, state.view.visibleBars));
  const offset = Math.min(Math.max(0, state.view.offsetBars), Math.max(0, total - count));
  state.view.offsetBars = offset;
  const end = total - offset;
  return { start: end - count, end };
}
function initChartInteraction() {
  const canvas = $('chart');
  const zoom = factor => {
    state.view.visibleBars = Math.round(Math.min(BACKTEST_BARS, Math.max(20, state.view.visibleBars * factor)));
    drawCurrentChart();
  };
  $('zoomIn').onclick = () => zoom(0.75);
  $('zoomOut').onclick = () => zoom(1.33);
  $('zoomReset').onclick = () => {
    state.view.visibleBars = 100;
    state.view.offsetBars = 0;
    drawCurrentChart();
  };
  canvas.addEventListener(
    'wheel',
    e => {
      e.preventDefault();
      zoom(e.deltaY > 0 ? 1.12 : 0.89);
    },
    { passive: false },
  );
  let drag = null;
  canvas.addEventListener('mousedown', e => {
    drag = { x: e.clientX, offset: state.view.offsetBars };
  });
  addEventListener('mouseup', () => {
    drag = null;
  });
  canvas.addEventListener('mousemove', e => {
    const box = canvas.getBoundingClientRect(),
      plotW = box.width - 80;
    const count = Math.min(state.candles.length, state.view.visibleBars),
      barW = plotW / Math.max(1, count);
    if (drag) state.view.offsetBars = Math.max(0, drag.offset + Math.round((e.clientX - drag.x) / barW));
    state.view.hoverIndex = Math.floor((e.clientX - box.left - 10) / barW);
    drawCurrentChart();
  });
  canvas.addEventListener('mouseleave', () => {
    state.view.hoverIndex = -1;
    drawCurrentChart();
  });
  // Touch: one finger drags horizontally (pan + crosshair), two fingers pinch to zoom.
  // CSS sets touch-action: pan-y, so vertical swipes still scroll the page.
  let touch = null;
  const barWidth = () =>
    (canvas.getBoundingClientRect().width - 80) / Math.max(1, Math.min(state.candles.length, state.view.visibleBars));
  const hoverAt = clientX => {
    state.view.hoverIndex = Math.floor((clientX - canvas.getBoundingClientRect().left - 10) / barWidth());
  };
  canvas.addEventListener(
    'touchstart',
    e => {
      if (e.touches.length === 2)
        touch = { pinch: Math.abs(e.touches[0].clientX - e.touches[1].clientX), bars: state.view.visibleBars };
      else touch = { x: e.touches[0].clientX, offset: state.view.offsetBars };
      hoverAt(e.touches[0].clientX);
      drawCurrentChart();
    },
    { passive: true },
  );
  canvas.addEventListener(
    'touchmove',
    e => {
      if (!touch) return;
      if (e.touches.length === 2 && touch.pinch) {
        const spread = Math.abs(e.touches[0].clientX - e.touches[1].clientX) || 1;
        state.view.visibleBars = Math.round(Math.min(BACKTEST_BARS, Math.max(20, (touch.bars * touch.pinch) / spread)));
      } else if (e.touches.length === 1 && touch.x !== undefined) {
        state.view.offsetBars = Math.max(0, touch.offset + Math.round((e.touches[0].clientX - touch.x) / barWidth()));
        hoverAt(e.touches[0].clientX);
      }
      drawCurrentChart();
    },
    { passive: true },
  );
  canvas.addEventListener(
    'touchend',
    e => {
      if (!e.touches.length) touch = null;
    },
    { passive: true },
  );
  const setMode = mode => {
    state.strategyMode = mode;
    $('enhancedMode').classList.toggle('active', mode === 'enhanced');
    $('originalMode').classList.toggle('active', mode === 'original');
    updateQuantWorkbench();
    drawCurrentChart();
  };
  $('enhancedMode').onclick = () => setMode('enhanced');
  $('originalMode').onclick = () => setMode('original');
}
// Redraw only the charts (no indicator/backtest recompute) — used by hover, drag and zoom.
function drawCurrentChart() {
  if (state.candles.length < 20) return;
  drawChart(state.candles, state.indicators || indicators(state.candles));
  if (state.quantBacktest) draw4DSubchart(state.candles, state.quantBacktest.series);
}

/* ---------- main chart ---------- */
function drawChart(rows, ind) {
  const canvas = $('chart'),
    box = canvas.getBoundingClientRect(),
    dpr = devicePixelRatio || 1;
  canvas.width = box.width * dpr;
  canvas.height = box.height * dpr;
  const c = canvas.getContext('2d');
  c.scale(dpr, dpr);
  const W = box.width,
    H = box.height,
    pad = { t: 18, r: 70, b: 52, l: 10 },
    cw = W - pad.l - pad.r,
    ch = H - pad.t - pad.b;
  const { start, end } = visibleWindow(rows.length),
    visible = rows.slice(start, end);
  const high = Math.max(...visible.map(x => x.h), ...ind.up.slice(start, end)),
    low = Math.min(...visible.map(x => x.l), ...ind.low.slice(start, end));
  const volMax = Math.max(...visible.map(x => x.v)),
    digits = visible.at(-1).c > 1000 ? 0 : visible.at(-1).c > 1 ? 2 : 4;
  const y = v => pad.t + ((high - v) / (high - low)) * ch * 0.78,
    x = i => pad.l + ((i + 0.5) * cw) / visible.length;
  c.strokeStyle = '#17334f';
  c.lineWidth = 1;
  c.font = '9px DM Mono';
  c.fillStyle = '#7893ad';
  for (let i = 0; i < 6; i++) {
    const yy = pad.t + (i * ch * 0.78) / 5,
      price = high - ((high - low) * i) / 5;
    c.beginPath();
    c.moveTo(pad.l, yy);
    c.lineTo(W - pad.r, yy);
    c.stroke();
    c.fillText(fmt(price, digits), W - pad.r + 8, yy + 3);
  }
  c.fillStyle = 'rgba(80,110,200,.07)';
  c.beginPath();
  ind.up.slice(start, end).forEach((v, i) => (i ? c.lineTo(x(i), y(v)) : c.moveTo(x(i), y(v))));
  ind.low
    .slice(start, end)
    .map((v, i) => [i, v])
    .reverse()
    .forEach(([i, v]) => c.lineTo(x(i), y(v)));
  c.fill();
  const line = (vals, color, width = 1, dash = []) => {
    c.save();
    c.setLineDash(dash);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.beginPath();
    vals.slice(start, end).forEach((v, i) => (i ? c.lineTo(x(i), y(v)) : c.moveTo(x(i), y(v))));
    c.stroke();
    c.restore();
  };
  line(ind.up, '#506ec8');
  line(ind.low, '#506ec8');
  line(ind.mid, '#506ec8', 1, [2, 3]);
  line(ind.e50, '#f3b84b', 1.2);
  line(ind.e, '#b8ff3d', 1.2);
  const barW = Math.max(1, (cw / visible.length) * 0.58),
    volBase = pad.t + ch;
  visible.forEach((r, i) => {
    const green = r.c >= r.o;
    c.fillStyle = green ? '#43e6a033' : '#ff6b6333';
    const vh = (r.v / volMax) * ch * 0.16;
    c.fillRect(x(i) - barW / 2, volBase - vh, barW, vh);
    c.strokeStyle = green ? '#43e6a0' : '#ff6b63';
    c.fillStyle = c.strokeStyle;
    c.beginPath();
    c.moveTo(x(i), y(r.h));
    c.lineTo(x(i), y(r.l));
    c.stroke();
    c.fillRect(x(i) - barW / 2, y(Math.max(r.o, r.c)), barW, Math.max(1, Math.abs(y(r.o) - y(r.c))));
  });
  const signals = state.quantBacktest?.[state.strategyMode === 'original' ? 'base' : 'enhanced']?.signals;
  if (signals?.length === rows.length)
    signals.slice(start, end).forEach((s, i) => {
      if (!s) return;
      const r = visible[i],
        xx = x(i);
      c.beginPath();
      if (s === 'BUY') {
        c.fillStyle = '#3dd6a0';
        const yy = y(r.l) + 6;
        c.moveTo(xx, yy);
        c.lineTo(xx - 5, yy + 8);
        c.lineTo(xx + 5, yy + 8);
        c.fill();
      } else if (s === 'EXIT') {
        c.fillStyle = '#ff6f7d';
        const yy = y(r.h) - 6;
        c.moveTo(xx, yy);
        c.lineTo(xx - 5, yy - 8);
        c.lineTo(xx + 5, yy - 8);
        c.fill();
      } else if (s === 'FILTER') {
        c.strokeStyle = '#f5bd57';
        c.lineWidth = 1.4;
        const yy = y(r.h) - 9;
        c.moveTo(xx - 3, yy - 3);
        c.lineTo(xx + 3, yy + 3);
        c.moveTo(xx + 3, yy - 3);
        c.lineTo(xx - 3, yy + 3);
        c.stroke();
        c.lineWidth = 1;
      }
    });
  c.fillStyle = '#7893ad';
  const step = Math.max(1, Math.floor(visible.length / 6));
  let labelEnd = -Infinity;
  for (let i = 0; i < visible.length; i += step) {
    const label = formatBarTime(visible[i].t),
      w = c.measureText(label).width,
      lx = Math.min(Math.max(pad.l, x(i) - w / 2), W - pad.r - w);
    if (lx < labelEnd + 8) continue;
    c.fillText(label, lx, H - 12);
    labelEnd = lx + w;
  }
  const last = visible.at(-1);
  c.fillStyle = last.c >= last.o ? '#43e6a0' : '#ff6b63';
  c.fillRect(W - pad.r, y(last.c) - 9, pad.r, 18);
  c.fillStyle = '#06110d';
  c.fillText(fmt(last.c, digits), W - pad.r + 6, y(last.c) + 3);
  const hovering = state.view.hoverIndex >= 0 && state.view.hoverIndex < visible.length;
  const hover = hovering ? state.view.hoverIndex : visible.length - 1,
    hr = visible[hover],
    atr = state.quantBacktest?.series?.atr?.[start + hover];
  if (hovering) {
    c.save();
    c.setLineDash([3, 3]);
    c.strokeStyle = '#7893ad88';
    c.beginPath();
    c.moveTo(x(hover), pad.t);
    c.lineTo(x(hover), H - pad.b + 30);
    c.stroke();
    c.restore();
  }
  $('ohlcTime').textContent = formatBarTime(hr.t, true);
  $('ohlc').textContent =
    `O ${fmt(hr.o, digits)}  H ${fmt(hr.h, digits)}  L ${fmt(hr.l, digits)}  C ${fmt(hr.c, digits)}`;
  $('chartAtr').textContent = Number.isFinite(atr)
    ? `ATR ${fmt(atr, digits)} (${fmt((atr / hr.c) * 100, 2)}%)`
    : 'ATR --';
}
function formatBarTime(t, full) {
  const d = new Date(t),
    pad = n => String(n).padStart(2, '0');
  const date = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
    time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (state.frame === '1s') return `${time}:${pad(d.getSeconds())}`;
  if (['1d', '1w'].includes(state.frame)) return full ? `${d.getFullYear()}/${date}` : date;
  if (state.frame === '1M') return `${d.getFullYear()}/${pad(d.getMonth() + 1)}`;
  return full ? `${date} ${time}` : d.getHours() === 0 && d.getMinutes() === 0 ? date : time;
}

/* ---------- 4D subchart: net flow + OI Δ% + leverage Z + BB bandwidth ---------- */
function draw4DSubchart(rows, series) {
  const { context: c, width, height } = setupCanvas('telemetryChart', 190);
  const { start, end } = visibleWindow(rows.length),
    n = end - start;
  const pad = { l: 10, r: 64, t: 14, b: 18 },
    plotW = width - pad.l - pad.r,
    plotH = height - pad.t - pad.b;
  const x = i => pad.l + ((i + 0.5) * plotW) / n,
    midY = pad.t + plotH * 0.55;
  c.clearRect(0, 0, width, height);
  c.strokeStyle = '#2A2E39';
  c.beginPath();
  c.moveTo(pad.l, midY);
  c.lineTo(width - pad.r, midY);
  c.stroke();
  const flows = series.flow.slice(start, end),
    maxFlow = Math.max(1, ...flows.filter(Number.isFinite).map(Math.abs)),
    barW = Math.max(1, (plotW / n) * 0.58);
  flows.forEach((f, i) => {
    if (!Number.isFinite(f)) return;
    const h = (Math.abs(f) / maxFlow) * plotH * 0.42;
    c.fillStyle = f >= 0 ? 'rgba(0,230,118,.45)' : 'rgba(255,82,82,.45)';
    c.fillRect(x(i) - barW / 2, f >= 0 ? midY - h : midY, barW, h);
  });
  const path = (values, map, color, lineWidth, dash = []) => {
    c.save();
    c.strokeStyle = color;
    c.lineWidth = lineWidth;
    c.setLineDash(dash);
    c.beginPath();
    let open = false;
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) {
        open = false;
        return;
      }
      const yy = map(v);
      open ? c.lineTo(x(i), yy) : c.moveTo(x(i), yy);
      open = true;
    });
    c.stroke();
    c.restore();
  };
  const yOfZ = z => pad.t + ((3 - Math.max(-2, Math.min(3, z))) / 5) * plotH,
    cap = state.quantParams.levCap;
  c.save();
  c.strokeStyle = 'rgba(255,82,82,.65)';
  c.setLineDash([4, 4]);
  c.beginPath();
  c.moveTo(pad.l, yOfZ(cap));
  c.lineTo(width - pad.r, yOfZ(cap));
  c.stroke();
  c.restore();
  const widths = series.width.slice(start, end),
    wMax = Math.max(...widths),
    wMin = Math.min(...widths);
  path(widths, v => pad.t + plotH - ((v - wMin) / (wMax - wMin || 1)) * plotH * 0.85, '#22D3EE', 1.2, [2, 2]);
  const oiD = series.oiDelta.slice(start, end),
    oiMax = Math.max(0.05, ...oiD.filter(Number.isFinite).map(Math.abs));
  path(oiD, v => midY - (v / oiMax) * plotH * 0.4, '#FFD740', 1.3);
  path(series.levZ.slice(start, end), yOfZ, '#C084FC', 1.8);
  c.fillStyle = '#787B86';
  c.font = '9px DM Mono';
  c.fillText(`+${cap.toFixed(1)}σ`, width - pad.r + 6, yOfZ(cap) + 3);
  c.fillText('0 FLOW', width - pad.r + 6, midY + 3);
  c.fillText(usd(maxFlow, 1), width - pad.r + 6, pad.t + 8);
  if (!series.levZ.slice(start, end).some(Number.isFinite))
    c.fillText('Binance OI 历史仅覆盖最近 ~30 天 · 当前窗口无 OI 数据', pad.l + 6, pad.t + 10);
}
