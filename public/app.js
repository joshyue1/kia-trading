// Binance data is relayed by server.js so visitors never need direct access to Binance.
const API = '/bapi/spot';
const FAPI = '/bapi/fapi';
const FDAPI = '/bapi/fdata';
const frames = ['1s', '1m', '5m', '15m', '30m', '45m', '1h', '2h', '4h', '1d', '1w', '1M'];
const historyFrames = ['1min', '5min', '15min', '30min', '1h', '4h', '12h', '1day', '1week', '1month', 'all'];
const supported = new Set(['1s', '1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M']);
const watchAssets = ['SUI', 'SOL', 'ZEC', 'NEAR', 'XRP', 'BNB', 'HYPE', 'TRX', 'WLD'];
const allSymbols = ['BTC', 'ETH', ...watchAssets].map(asset => `${asset}USDT`);
const state = {
  symbol: 'BTCUSDT',
  frame: '15m',
  historyFrame: '1day',
  candles: [],
  ticker: {},
  derivatives: {},
  radarRows: {},
  quantParams: { bbPeriod: 20, bbStd: 2, volExpansion: 1.05, trailAtr: 2.6, levCap: 1.8 },
  strategyMode: 'enhanced',
  view: { visibleBars: 100, offsetBars: 0, hoverIndex: -1 },
  diagnostics: {
    spot: {
      name: 'Binance 现货 REST',
      status: 'checking',
      latency: '--',
      detail: 'K 线、现货行情与订单簿（服务器中转）',
    },
    futures: {
      name: 'Binance 合约 REST',
      status: 'checking',
      latency: '--',
      detail: 'OI、费率、基差与账户结构（服务器中转）',
    },
    websocket: { name: 'Binance K 线推送', status: 'checking', latency: '--', detail: '实时 K 线（服务器中转）' },
    tick: { name: 'Binance 逐笔推送', status: 'checking', latency: '--', detail: 'aggTrade Tick CVD（服务器中转）' },
    ibit: { name: 'BlackRock IBIT', status: 'checking', latency: '--', detail: '官方日频 NAV（策略实验室）' },
    prediction: {
      name: 'Polymarket × Kalshi',
      status: 'checking',
      latency: '--',
      detail: '公共盘口匹配（策略实验室）',
    },
  },
  quantBacktest: null,
  socket: null,
  score: null,
  polyScore: null,
  lastSignal: null,
  language: 'zh',
};
const $ = id => document.getElementById(id);
const fmt = (n, d = 2) => Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const compact = n => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 2 }).format(n);
const dict = {
  zh: {
    live: '实时数据',
    terminal: '交易终端',
    strategy: '策略引擎',
    alerts: '警报中心',
    marketOverview: '市场全景 / MARKET OVERVIEW',
    commandCenter: '数字资产<br><em>情报中枢</em>',
    subtitle: '实时追踪价格、未平仓量、杠杆情绪与资金动能，将复杂数据压缩为可执行信号。',
    signal: '综合信号',
    updated: '最后更新',
    source: '数据源',
    perpetual: '现货指数 · 实时',
    intelligence: '市场情报',
    realtimeAnalysis: '实时分析',
    compositeScore: '综合评分',
    waiting: '等待数据',
    trend: '趋势结构',
    momentum: '价格动能',
    leverage: '杠杆健康度',
    flow: '资金流向',
    volatility: '波动率环境',
    loadingAnalysis: '正在建立市场基线…',
    openInterest: '未平仓合约',
    funding: '资金费率',
    longShort: '多空账户比',
    capitalFlow: '主动资金流',
    realizedVol: '实现波动率',
    annualized: '20周期年化',
    alertCenter: '实时警报',
    clear: '清空',
    modelLogic: '模型逻辑',
    methodText:
      '信号由趋势 30%、动能 20%、杠杆 20%、资金流 20%、波动环境 10% 加权生成。高于 65 为多头，低于 35 为空头，中间区域保持观望。',
    disclaimer: '仅供研究，不构成投资建议。全部行情来自 Binance 公开接口，经服务器中转。',
    footer: '实时市场情报 · 仅供研究',
    bull: '多头',
    bear: '空头',
    neutral: '观望',
  },
  en: {
    live: 'LIVE DATA',
    terminal: 'TERMINAL',
    strategy: 'STRATEGY',
    alerts: 'ALERTS',
    marketOverview: 'MARKET OVERVIEW',
    commandCenter: 'DIGITAL ASSET<br><em>INTELLIGENCE</em>',
    subtitle:
      'Track price, open interest, leverage sentiment and capital momentum in real time — compressed into an actionable signal.',
    signal: 'COMPOSITE',
    updated: 'UPDATED',
    source: 'SOURCE',
    perpetual: 'SPOT INDEX · LIVE',
    intelligence: 'MARKET INTELLIGENCE',
    realtimeAnalysis: 'REAL-TIME',
    compositeScore: 'COMPOSITE SCORE',
    waiting: 'WAITING',
    trend: 'TREND STRUCTURE',
    momentum: 'PRICE MOMENTUM',
    leverage: 'LEVERAGE HEALTH',
    flow: 'CAPITAL FLOW',
    volatility: 'VOLATILITY REGIME',
    loadingAnalysis: 'Establishing market baseline…',
    openInterest: 'OPEN INTEREST',
    funding: 'FUNDING RATE',
    longShort: 'LONG / SHORT RATIO',
    capitalFlow: 'TAKER CAPITAL FLOW',
    realizedVol: 'REALIZED VOLATILITY',
    annualized: '20-PERIOD ANNUALIZED',
    alertCenter: 'LIVE ALERTS',
    clear: 'CLEAR',
    modelLogic: 'MODEL LOGIC',
    methodText:
      'Signal weights: trend 30%, momentum 20%, leverage 20%, capital flow 20%, volatility regime 10%. Above 65 is bullish, below 35 bearish, otherwise neutral.',
    disclaimer:
      'Research only, not investment advice. All market data comes from Binance public APIs, relayed by the server.',
    footer: 'LIVE MARKET INTELLIGENCE · RESEARCH USE ONLY',
    bull: 'BULLISH',
    bear: 'BEARISH',
    neutral: 'NEUTRAL',
  },
  id: {
    live: 'DATA LANGSUNG',
    terminal: 'TERMINAL',
    strategy: 'STRATEGI',
    alerts: 'PERINGATAN',
    marketOverview: 'TINJAUAN PASAR',
    commandCenter: 'PUSAT INTELIJEN<br><em>ASET DIGITAL</em>',
    subtitle:
      'Pantau harga, open interest, sentimen leverage, dan arus modal secara real-time menjadi sinyal yang dapat ditindaklanjuti.',
    signal: 'SINYAL',
    updated: 'DIPERBARUI',
    source: 'SUMBER',
    perpetual: 'INDEKS SPOT · LIVE',
    intelligence: 'INTELIJEN PASAR',
    realtimeAnalysis: 'REAL-TIME',
    compositeScore: 'SKOR KOMPOSIT',
    waiting: 'MENUNGGU',
    trend: 'STRUKTUR TREN',
    momentum: 'MOMENTUM HARGA',
    leverage: 'KESEHATAN LEVERAGE',
    flow: 'ARUS MODAL',
    volatility: 'REZIM VOLATILITAS',
    loadingAnalysis: 'Membangun baseline pasar…',
    openInterest: 'OPEN INTEREST',
    funding: 'FUNDING RATE',
    longShort: 'RASIO LONG / SHORT',
    capitalFlow: 'ARUS MODAL TAKER',
    realizedVol: 'VOLATILITAS REALISASI',
    annualized: 'TAHUNAN 20 PERIODE',
    alertCenter: 'PERINGATAN LIVE',
    clear: 'HAPUS',
    modelLogic: 'LOGIKA MODEL',
    methodText:
      'Bobot sinyal: tren 30%, momentum 20%, leverage 20%, arus modal 20%, volatilitas 10%. Di atas 65 bullish, di bawah 35 bearish, sisanya netral.',
    disclaimer:
      'Hanya untuk riset, bukan saran investasi. Semua data pasar berasal dari API publik Binance melalui server.',
    footer: 'INTELIJEN PASAR LANGSUNG · HANYA RISET',
    bull: 'BULLISH',
    bear: 'BEARISH',
    neutral: 'NETRAL',
  },
};
Object.assign(dict.zh, {
  secondaryWatch: '二级观察池',
  predictionDecision: '加密主题鲸鱼追踪',
  polySentiment: '鲸鱼资金方向',
  loadingMarkets: '正在扫描加密主题大额成交…',
  crossDecision: '跨市场决策',
  crossWaiting: '等待技术面与鲸鱼资金完成同步。',
});
Object.assign(dict.en, {
  secondaryWatch: 'SECONDARY WATCHLIST',
  predictionDecision: 'CRYPTO WHALE TRACKER',
  polySentiment: 'WHALE FLOW DIRECTION',
  loadingMarkets: 'Scanning large crypto-theme trades…',
  crossDecision: 'CROSS-MARKET DECISION',
  crossWaiting: 'Waiting for technicals and whale flow to synchronize.',
});
Object.assign(dict.id, {
  secondaryWatch: 'DAFTAR PANTAU SEKUNDER',
  predictionDecision: 'PELACAK WHALE KRIPTO',
  polySentiment: 'ARAH ARUS WHALE',
  loadingMarkets: 'Memindai transaksi besar bertema kripto…',
  crossDecision: 'KEPUTUSAN LINTAS PASAR',
  crossWaiting: 'Menunggu sinkronisasi teknikal dan arus whale.',
});

function translate(lang) {
  state.language = lang;
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const value = dict[lang][el.dataset.i18n];
    if (value) el.innerHTML = value;
  });
  if (state.score !== null) updateSignalUI(state.score);
}
function diagnosticKey(url) {
  if (url.startsWith(API)) return 'spot';
  if (url.startsWith(FAPI) || url.startsWith(FDAPI)) return 'futures';
  if (url.includes('/api/strategy/ibit')) return 'ibit';
  if (url.includes('/api/strategy/polymarket-pairs')) return 'prediction';
  return null;
}
function setDiagnostic(key, status, latency, detail) {
  if (!state.diagnostics[key]) return;
  Object.assign(state.diagnostics[key], { status, latency, detail: detail || state.diagnostics[key].detail });
  renderDiagnostics();
}
// Binance requests made in the same moment are merged into one POST /bapi/batch round trip.
// Behind slow tunnels / HTTP/1.1 (6 connections per host, 2 held by live streams) dozens of
// separate requests would queue past their timeout.
const batchQueue = [];
let batchTimer = null;
function flushBatch() {
  batchTimer = null;
  const items = batchQueue.splice(0, 25); // server accepts at most 25 paths per batch
  if (batchQueue.length) batchTimer = setTimeout(flushBatch, 0);
  const started = performance.now(),
    controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 30000);
  fetch('/bapi/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(items.map(item => item.url)),
    signal: controller.signal,
  })
    .then(res => {
      if (!res.ok) throw new Error(`${res.status}`);
      return res.json();
    })
    .then(results => {
      const elapsed = Math.round(performance.now() - started);
      $('latency').textContent = `${elapsed} ms`;
      results.forEach((result, index) => {
        const item = items[index],
          key = diagnosticKey(item.url);
        if (result.status === 200) {
          if (key) setDiagnostic(key, 'online', `${elapsed}ms`);
          item.resolve(result.body);
        } else {
          if (key) setDiagnostic(key, 'offline', 'ERR', `HTTP ${result.status}`);
          item.reject(new Error(`${result.status}`));
        }
      });
    })
    .catch(error =>
      items.forEach(item => {
        const key = diagnosticKey(item.url);
        if (key)
          setDiagnostic(key, 'offline', 'ERR', error.name === 'AbortError' ? '请求超时' : `网络错误 ${error.message}`);
        item.reject(error);
      }),
    )
    .finally(() => clearTimeout(timer));
}
function getJSON(url) {
  if (!url.startsWith('/bapi/')) return fetchDirectJSON(url);
  return new Promise((resolve, reject) => {
    batchQueue.push({ url, resolve, reject });
    if (!batchTimer) batchTimer = setTimeout(flushBatch, 20);
  });
}
async function fetchDirectJSON(url) {
  const started = performance.now(),
    controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 25000),
    key = diagnosticKey(url);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`${res.status}`);
    const data = await res.json(),
      elapsed = Math.round(performance.now() - started);
    $('latency').textContent = `${elapsed} ms`;
    if (key) setDiagnostic(key, 'online', `${elapsed}ms`);
    return data;
  } catch (error) {
    if (key)
      setDiagnostic(key, 'offline', 'ERR', error.name === 'AbortError' ? '请求超时' : `HTTP/网络错误 ${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
async function loadCandles() {
  $('chartLoading').style.display = 'grid';
  loadFrameDerivatives();
  const symbol = state.symbol,
    frame = state.frame;
  try {
    const rows = await fetchKlines(symbol, frame, BACKTEST_BARS);
    if (symbol !== state.symbol || frame !== state.frame) return;
    state.candles = rows;
    computeAndRender();
    $('connectionText').textContent = 'LIVE';
  } catch (e) {
    $('chartLoading').textContent = 'DATA SOURCE UNAVAILABLE · RETRYING';
    $('connectionText').textContent = 'RETRYING';
    setTimeout(loadCandles, 5000);
  } finally {
    if (state.candles.length) $('chartLoading').style.display = 'none';
  }
  if (heat.frame !== state.frame) scheduleHeatmap(300);
}
async function loadMarket() {
  try {
    const settled = await Promise.allSettled(allSymbols.map(s => getJSON(`${API}/ticker/24hr?symbol=${s}`)));
    settled.forEach(result => {
      if (result.status !== 'fulfilled') return;
      const t = result.value;
      state.ticker[t.symbol] = t;
      if (t.symbol === 'BTCUSDT' || t.symbol === 'ETHUSDT') {
        const pre = t.symbol === 'BTCUSDT' ? 'btc' : 'eth';
        $(`${pre}Price`).textContent = `$${fmt(+t.lastPrice, +t.lastPrice > 1000 ? 0 : 2)}`;
        $(`${pre}Change`).textContent = `${+t.priceChangePercent >= 0 ? '+' : ''}${fmt(t.priceChangePercent)}%`;
        $(`${pre}Change`).style.color = +t.priceChangePercent >= 0 ? 'var(--green)' : 'var(--red)';
      }
    });
    renderWatchlist();
    $('updatedAt').textContent = new Date().toLocaleTimeString();
  } catch (e) {}
}
async function loadDerivatives() {
  try {
    const s = state.symbol;
    const [oi, premium, ratio, taker, top] = await Promise.all([
      getJSON(`${FAPI}/openInterest?symbol=${s}`),
      getJSON(`${FAPI}/premiumIndex?symbol=${s}`),
      getJSON(`${FDAPI}/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=2`),
      getJSON(`${FDAPI}/takerlongshortRatio?symbol=${s}&period=5m&limit=2`),
      getJSON(`${FDAPI}/topLongShortPositionRatio?symbol=${s}&period=5m&limit=1`),
    ]);
    const price = +(state.ticker[s]?.lastPrice || premium.markPrice);
    const oiUsd = +oi.openInterest * price;
    const old = state.derivatives.oiUsd || oiUsd;
    state.derivatives = {
      oiUsd,
      funding: +premium.lastFundingRate,
      ratio: +ratio.at(-1).longShortRatio,
      taker: +taker.at(-1).buySellRatio,
      topRatio: +top.at(-1)?.longShortRatio,
      topLong: +top.at(-1)?.longAccount,
      oiDelta: ((oiUsd - old) / old) * 100,
    };
    updateMetrics();
    computeAndRender();
    if (Object.keys(state.radarRows).length) renderMtfRadar();
  } catch (e) {
    console.warn('Derivatives source unavailable', e);
  }
}
function updateMetrics() {
  const d = state.derivatives;
  $('openInterest').textContent = d.oiUsd ? `$${compact(d.oiUsd)}` : '--';
  $('oiDelta').textContent = `${d.oiDelta >= 0 ? '+' : ''}${fmt(d.oiDelta || 0)}% since refresh`;
  $('funding').textContent = d.funding !== undefined ? `${fmt(d.funding * 100, 4)}%` : '--';
  $('fundingHint').textContent = d.funding > 0 ? 'Longs pay shorts' : 'Shorts pay longs';
  $('longShort').textContent = d.ratio ? fmt(d.ratio, 3) : '--';
  $('longShortHint').textContent = d.ratio > 1 ? 'Long accounts dominant' : 'Short accounts dominant';
  const flow = (d.taker - 1) * 100;
  $('capitalFlow').textContent = d.taker ? `${flow >= 0 ? '+' : ''}${fmt(flow)}%` : '--';
  $('flowHint').textContent = d.taker > 1 ? 'Net aggressive buying' : 'Net aggressive selling';
  $('topRatio').textContent = Number.isFinite(d.topRatio) ? fmt(d.topRatio, 3) : '--';
  $('topRatioHint').textContent = Number.isFinite(d.topLong) ? `大户多头持仓 ${fmt(d.topLong * 100, 1)}%` : '--';
}
function ema(values, n) {
  const out = [],
    k = 2 / (n + 1);
  values.forEach((v, i) => out.push(i ? v * k + out[i - 1] * (1 - k) : v));
  return out;
}
function indicators(rows) {
  const closes = rows.map(x => x.c),
    e = ema(closes, 200),
    e50 = ema(closes, 50),
    mid = [],
    up = [],
    low = [];
  closes.forEach((v, i) => {
    const a = closes.slice(Math.max(0, i - 19), i + 1),
      m = a.reduce((s, x) => s + x, 0) / a.length,
      sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
    mid.push(m);
    up.push(m + 2 * sd);
    low.push(m - 2 * sd);
  });
  return { e, e50, mid, up, low };
}
function computeAndRender() {
  if (state.candles.length < 20) return;
  const rows = state.candles,
    ind = indicators(rows);
  state.indicators = ind;
  const last = rows.at(-1),
    prev = rows.at(-6) || rows[0],
    d = state.derivatives;
  const trend = clamp(50 + ((last.c - ind.e.at(-1)) / last.c) * 900);
  const momentum = clamp(50 + ((last.c - prev.c) / prev.c) * 650);
  const leverage = clamp(62 - Math.abs((d.funding || 0) * 10000) * 3 - Math.max(0, (d.ratio || 1) - 1) * 25);
  const flow = clamp(50 + ((d.taker || 1) - 1) * 100);
  const returns = rows
    .slice(-21)
    .map((x, i, a) => (i ? Math.log(x.c / a[i - 1].c) : 0))
    .slice(1);
  const sd = Math.sqrt(returns.reduce((s, x) => s + x * x, 0) / returns.length);
  const annual = Math.min(999, sd * Math.sqrt(periodsPerYear(state.frame)) * 100);
  const vol = clamp(75 - Math.max(0, annual - 55) * 0.7);
  const score = Math.round(0.3 * trend + 0.2 * momentum + 0.2 * leverage + 0.2 * flow + 0.1 * vol);
  state.score = score;
  state.factors = { trend, momentum, leverage, flow, vol };
  $('realizedVol').textContent = `${fmt(annual, 1)}%`;
  updateSignalUI(score);
  drawChart(rows, ind);
  updateQuantWorkbench();
  maybeAlert(score);
}
function periodsPerYear(f) {
  const mins = {
    '1s': 1 / 60,
    '1m': 1,
    '5m': 5,
    '15m': 15,
    '30m': 30,
    '45m': 45,
    '1h': 60,
    '2h': 120,
    '4h': 240,
    '12h': 720,
    '1d': 1440,
    '1w': 10080,
    '1M': 43800,
  }[f];
  return 525600 / mins;
}
const clamp = n => Math.max(0, Math.min(100, n));
function updateSignalUI(score) {
  const key = score >= 65 ? 'bull' : score <= 35 ? 'bear' : 'neutral',
    label = dict[state.language][key];
  $('score').textContent = score;
  $('signalBadge').className = `signal-badge ${key}`;
  $('signalBadge').innerHTML = `● <span>${label}</span>`;
  $('heroSignal').querySelector('strong').textContent = label;
  $('heroSignal').querySelector('span').textContent = `${score} / 100`;
  $('gaugeNeedle').style.transform = `rotate(${score * 1.8}deg)`;
  Object.entries(state.factors || {}).forEach(([k, v]) => {
    const map = { trend: 'trend', momentum: 'momentum', leverage: 'leverage', flow: 'flow', vol: 'vol' };
    $(map[k] + 'Factor').textContent = Math.round(v);
    $(map[k] + 'Bar').style.width = `${v}%`;
    $(map[k] + 'Bar').style.background = v < 40 ? 'var(--red)' : v < 60 ? 'var(--amber)' : 'var(--lime)';
  });
  const notes = {
    zh: {
      bull: '趋势与资金动能形成共振，偏多观察；留意高杠杆和突发波动。',
      bear: '结构与主动资金偏弱，防守优先；等待趋势重新站稳。',
      neutral: '多空因子互相抵消，暂无统计优势，等待确认。',
    },
    en: {
      bull: 'Trend and capital momentum align bullishly; watch leverage and volatility.',
      bear: 'Structure and active flow are weak; prioritize defense and wait for recovery.',
      neutral: 'Bull and bear factors offset. No statistical edge; await confirmation.',
    },
    id: {
      bull: 'Tren dan momentum modal selaras bullish; pantau leverage dan volatilitas.',
      bear: 'Struktur dan arus aktif lemah; utamakan defensif dan tunggu pemulihan.',
      neutral: 'Faktor bullish dan bearish seimbang; tunggu konfirmasi.',
    },
  };
  $('strategyNote').textContent = notes[state.language][key];
  updatePredictionDecision();
}
function maybeAlert(score) {
  const signal = score >= 65 ? 'bull' : score <= 35 ? 'bear' : 'neutral';
  if (state.lastSignal && signal !== state.lastSignal)
    addAlert(
      signal,
      `${state.symbol.replace('USDT', '')} composite signal changed to ${dict[state.language][signal]} (${score})`,
    );
  state.lastSignal = signal;
}
function addAlert(type, message) {
  const div = document.createElement('div');
  div.className = `alert-item ${type}`;
  div.innerHTML = `<time>${new Date().toLocaleTimeString()}</time><b>${dict[state.language][type]}</b><span>${message}</span>`;
  $('alertFeed').prepend(div);
  if (Notification.permission === 'granted') new Notification('Bluetraders', { body: message });
}
function marketContextScore(bullBias) {
  const d = state.derivatives;
  let score = state.score ?? 50;
  if (Number.isFinite(d.oiDelta) && d.oiDelta > 0) score += bullBias ? 5 : -5;
  if (Math.abs(d.funding || 0) > 0.0003) score += d.funding > 0 ? -6 : 6;
  if ((d.ratio || 1) > 1.35) score -= 6;
  if ((d.ratio || 1) < 0.75) score += 6;
  if ((d.taker || 1) > 1.05) score += 6;
  if ((d.taker || 1) < 0.95) score -= 6;
  return clamp(score);
}
function analyzeTimeframe(rows) {
  const ind = indicators(rows),
    last = rows.at(-1),
    ema200 = ind.e.at(-1),
    ema50 = ind.e50.at(-1),
    upper = ind.up.at(-1),
    lower = ind.low.at(-1),
    middle = ind.mid.at(-1),
    width = (upper - lower) / middle,
    previousWidth = (ind.up.at(-6) - ind.low.at(-6)) / ind.mid.at(-6),
    expanding = width > previousWidth,
    breakout = last.h > upper,
    breakdown = last.l < lower;
  let technical = 50;
  technical +=
    (last.c > ema200 ? 12 : -12) +
    (ema50 > ema200 ? 14 : -14) +
    (last.c > ema50 ? 9 : -9) +
    (last.c > middle ? 7 : -7) +
    (breakout ? 12 : 0) -
    (breakdown ? 12 : 0) +
    (expanding ? (last.c > middle ? 6 : -6) : 0);
  const context = marketContextScore(technical >= 50),
    score = Math.round(clamp(technical * 0.72 + context * 0.28));
  let key = 'neutral',
    label = '观望';
  if (score >= 72 && breakout && expanding) {
    key = 'strong-bull';
    label = '强买';
  } else if (score >= 60) {
    key = 'bull';
    label = '买入';
  } else if (score <= 28 && breakdown && expanding) {
    key = 'strong-bear';
    label = '强卖';
  } else if (score <= 40) {
    key = 'bear';
    label = '卖出';
  }
  const detail = `E50${ema50 > ema200 ? '↑' : '↓'}E200 · BB${expanding ? '扩' : '缩'} · ${score}`;
  return { key, label, score, detail };
}
const radarFrames = ['1s', '1m', '5m', '15m', '30m', '45m', '1h', '2h', '4h', '1d', '1w', '1M'];
// What each 10-point band of a radar score means. Thresholds mirror analyzeTimeframe():
// <=40 sell, >=60 buy, <=28 / >=72 become strong only together with a band break and expanding width.
const RADAR_BANDS = [
  {
    tone: 'bear3',
    name: '极度空头',
    signal: '卖出 / 强卖',
    desc: '各项技术条件几乎全部偏空，衍生品环境也偏空；若同时跌破布林下轨且带宽扩张即为强卖',
  },
  {
    tone: 'bear3',
    name: '强势空头',
    signal: '卖出 / 强卖',
    desc: '价格在 EMA50、EMA200 之下且均线空头排列；跌破下轨并扩张时为强卖',
  },
  {
    tone: 'bear2',
    name: '空头',
    signal: '卖出（≤28 可升级强卖）',
    desc: '空头结构确立；28 分及以下且跌破下轨、带宽扩张时为强卖',
  },
  { tone: 'bear1', name: '偏空', signal: '卖出', desc: '空头条件占优但未全面确认，40 分及以下即给出卖出' },
  { tone: 'flat', name: '中性偏空', signal: '观望', desc: '多空条件互相抵消，略偏空，不给方向信号' },
  { tone: 'flat', name: '中性偏多', signal: '观望', desc: '多空条件互相抵消，略偏多，不给方向信号' },
  { tone: 'bull1', name: '偏多', signal: '买入', desc: '多头条件占优，60 分及以上即给出买入' },
  {
    tone: 'bull2',
    name: '多头',
    signal: '买入（≥72 可升级强买）',
    desc: '多头结构确立；72 分及以上且突破上轨、带宽扩张时为强买',
  },
  {
    tone: 'bull3',
    name: '强势多头',
    signal: '买入 / 强买',
    desc: '价格在 EMA50、EMA200 之上且均线多头排列；突破上轨并扩张时为强买',
  },
  {
    tone: 'bull3',
    name: '极度多头',
    signal: '买入 / 强买',
    desc: '各项条件几乎全部偏多；注意可能已过热，追高风险上升',
  },
];
const radarBand = score => RADAR_BANDS[Math.min(9, Math.max(0, Math.floor(score / 10)))];
function renderRadarScale(activeScore) {
  const box = $('mtfScale');
  if (!box) return;
  const active = Number.isFinite(activeScore) ? Math.min(9, Math.max(0, Math.floor(activeScore / 10))) : -1;
  box.innerHTML =
    `<div class="mtf-scale-bar">${RADAR_BANDS.map(
      (band, i) =>
        `<div class="mtf-band ${band.tone}${i === active ? ' active' : ''}" title="${i * 10}–${i * 10 + 10} 分 · ${band.name} · ${band.signal}：${band.desc}"><b>${i * 10}–${i * 10 + 10}</b><span>${band.name}</span><em>${band.signal}</em></div>`,
    ).join('')}</div>` +
    `<p class="mtf-scale-note">分数 = 技术面 72%（基准 50：价格 vs EMA200 ±12、EMA50 vs EMA200 ±14、价格 vs EMA50 ±9、价格 vs 布林中轨 ±7、突破上轨 +12 / 跌破下轨 −12、带宽扩张 ±6）+ 市场环境 28%（综合评分经 OI、资金费率、多空比、主动买卖比修正）。` +
    `右上角「共振强度」= 50% + 各周期偏离 50 分的加权平均（大周期权重更高）：50–55% 各周期分歧，55–65% 轻度一致，65–80% 明显一致，80% 以上高度一致；前面的多头 / 空头表示一致的方向。${active >= 0 ? `高亮格 = 主图周期 ${state.frame} 当前所在区间。` : ''}</p>`;
}
function renderMtfRadar() {
  const cards = radarFrames.map(frame =>
    state.radarRows[frame]?.length
      ? { frame, ...analyzeTimeframe(state.radarRows[frame]) }
      : { frame, key: 'neutral', label: 'NO DATA', score: 50, detail: '数据不可用' },
  );
  $('mtfRadar').innerHTML = cards
    .map(
      card =>
        `<button class="mtf-card ${card.key} ${card.frame === state.frame ? 'active' : ''}" data-frame="${card.frame}" title="${card.frame} 评分 ${card.score}：${radarBand(card.score).name} · ${radarBand(card.score).signal}"><b>${card.frame}</b><strong>${card.label}</strong><small>${card.detail}</small><i class="mtf-meter ${radarBand(card.score).tone}"><i style="width:${card.score}%"></i></i></button>`,
    )
    .join('');
  document.querySelectorAll('.mtf-card[data-frame]').forEach(
    button =>
      (button.onclick = () => {
        state.frame = button.dataset.frame;
        document
          .querySelectorAll('.timeframes button')
          .forEach(item => item.classList.toggle('active', item.textContent === state.frame));
        loadCandles();
        connectSocket();
      }),
  );
  const weighted = cards.reduce((sum, card, index) => sum + (card.score - 50) * (1 + index / 12), 0),
    direction = weighted > 8 ? '多头' : weighted < -8 ? '空头' : '混合',
    consensus = Math.round(clamp(50 + Math.abs(weighted) / cards.length));
  $('mtfConsensus').textContent = `${direction} ${consensus}%`;
  renderRadarScale(cards.find(card => card.frame === state.frame && card.label !== 'NO DATA')?.score);
}
async function loadMtfRadar() {
  const requestedSymbol = state.symbol;
  $('mtfRadar').innerHTML = radarFrames
    .map(frame => `<button class="mtf-card"><b>${frame}</b><strong>LOADING</strong><small>--</small></button>`)
    .join('');
  const results = await Promise.allSettled(
    radarFrames.map(frame =>
      getJSON(
        `${API}/klines?symbol=${requestedSymbol}&interval=${frame === '45m' ? '15m' : frame}&limit=${frame === '45m' ? 630 : 210}`,
      ),
    ),
  );
  if (requestedSymbol !== state.symbol) return;
  state.radarRows = {};
  radarFrames.forEach((frame, index) => {
    const result = results[index];
    if (result.status !== 'fulfilled') return;
    let rows = result.value.map(parseKline);
    state.radarRows[frame] = frame === '45m' ? aggregate45(rows) : rows;
  });
  renderMtfRadar();
}
function updateTradePlan() {
  if (state.candles.length < 20 || state.score === null) return;
  const rows = state.candles,
    last = rows.at(-1),
    ind = indicators(rows),
    trueRanges = rows
      .slice(-15)
      .map((row, index, array) =>
        index
          ? Math.max(row.h - row.l, Math.abs(row.h - array[index - 1].c), Math.abs(row.l - array[index - 1].c))
          : row.h - row.l,
      ),
    atr = trueRanges.reduce((sum, value) => sum + value, 0) / trueRanges.length,
    widthNow = (ind.up.at(-1) - ind.low.at(-1)) / ind.mid.at(-1),
    widthPrev = (ind.up.at(-6) - ind.low.at(-6)) / ind.mid.at(-6),
    bullTrend = last.c > ind.e50.at(-1) && ind.e50.at(-1) > ind.e.at(-1),
    bearTrend = last.c < ind.e50.at(-1) && ind.e50.at(-1) < ind.e.at(-1),
    longSetup = state.score >= 65 && bullTrend && last.h > ind.up.at(-1) && widthNow > widthPrev,
    shortSetup = state.score <= 35 && bearTrend && last.l < ind.low.at(-1) && widthNow > widthPrev,
    direction = longSetup ? 1 : shortSetup ? -1 : 0,
    priceDigits = last.c > 1000 ? 0 : last.c > 1 ? 2 : 5,
    entry = last.c,
    stop = entry - direction * atr * 1.5,
    tp1 = entry + direction * atr * 2,
    tp2 = entry + direction * atr * 3;
  const status = direction > 0 ? 'LONG SETUP' : direction < 0 ? 'SHORT SETUP' : 'NO TRADE';
  $('planStatus').textContent = status;
  $('planStatus').style.color = direction > 0 ? 'var(--green)' : direction < 0 ? 'var(--red)' : 'var(--amber)';
  $('planEntry').textContent = `$${fmt(entry, priceDigits)}`;
  $('planStop').textContent = direction ? `$${fmt(stop, priceDigits)}` : '--';
  $('planTp1').textContent = direction ? `$${fmt(tp1, priceDigits)}` : '--';
  $('planTp2').textContent = direction ? `$${fmt(tp2, priceDigits)}` : '--';
  $('planRR').textContent = direction ? '1 : 2.0' : '--';
}
function setupCanvas(id, height) {
  const canvas = $(id),
    box = canvas.getBoundingClientRect(),
    dpr = devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(box.width * dpr));
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext('2d');
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { context, width: box.width, height };
}
function drawQuantLine(context, values, x, y, color, width = 1.4) {
  context.strokeStyle = color;
  context.lineWidth = width;
  context.beginPath();
  values.forEach((value, index) => (index ? context.lineTo(x(index), y(value)) : context.moveTo(x(index), y(value))));
  context.stroke();
}

function drawEquity(baseCurve, enhancedCurve) {
  const { context, width, height } = setupCanvas('equityChart', 145),
    all = baseCurve.concat(enhancedCurve),
    min = Math.min(...all),
    max = Math.max(...all),
    range = max - min || 1,
    pad = { l: 36, r: 12, t: 22, b: 20 },
    x = index => pad.l + (index * (width - pad.l - pad.r)) / Math.max(1, baseCurve.length - 1),
    y = value => pad.t + ((max - value) / range) * (height - pad.t - pad.b);
  context.clearRect(0, 0, width, height);
  context.strokeStyle = '#17334f';
  for (let index = 0; index < 4; index++) {
    const yy = pad.t + (index * (height - pad.t - pad.b)) / 3;
    context.beginPath();
    context.moveTo(pad.l, yy);
    context.lineTo(width - pad.r, yy);
    context.stroke();
  }
  drawQuantLine(context, baseCurve, x, y, '#7893ad', 1.2);
  drawQuantLine(context, enhancedCurve, x, y, '#3dd6a0', 1.8);
  context.font = '9px DM Mono';
  context.fillStyle = '#7893ad';
  context.fillText('ORIGINAL', pad.l, 13);
  context.fillStyle = '#3dd6a0';
  context.fillText('ENHANCED', pad.l + 70, 13);
}
function updateQuantWorkbench() {
  if (!$('telemetryChart') || state.candles.length < 30) return;
  const rows = state.candles,
    p = state.quantParams,
    series = quantSeries(rows, p, currentOIPoints(), state.frame),
    costs = { slippage: slippageFor(state.symbol) },
    base = simulateStrategy(rows, series, false, p, state.frame, costs),
    enhanced = simulateStrategy(rows, series, true, p, state.frame, costs);
  const setMetric = (id, value, positive) => {
    const element = $(id);
    element.textContent = value;
    if (positive !== undefined) element.style.color = positive ? 'var(--green)' : 'var(--red)';
  };
  state.quantBacktest = { series, base, enhanced };
  setMetric('btBaseReturn', `${base.returnPct >= 0 ? '+' : ''}${fmt(base.returnPct, 1)}%`, base.returnPct >= 0);
  setMetric(
    'btEnhancedReturn',
    `${enhanced.returnPct >= 0 ? '+' : ''}${fmt(enhanced.returnPct, 1)}%`,
    enhanced.returnPct >= 0,
  );
  $('btBaseDrawdown').textContent = `-${fmt(base.maxDrawdown, 1)}%`;
  $('btEnhancedDrawdown').textContent = `-${fmt(enhanced.maxDrawdown, 1)}%`;
  $('btBaseWinrate').textContent = `${fmt(base.winRate, 1)}%`;
  $('btEnhancedWinrate').textContent = `${fmt(enhanced.winRate, 1)}%`;
  $('btBaseSharpe').textContent = fmt(base.sharpe, 2);
  $('btEnhancedSharpe').textContent = fmt(enhanced.sharpe, 2);
  $('btBaseTrades').textContent = `${base.trades}`;
  $('btEnhancedTrades').textContent = `${enhanced.trades} / ${enhanced.filtered}`;
  const hold = base.benchmark;
  setMetric(
    'btHold',
    `${hold.returnPct >= 0 ? '+' : ''}${fmt(hold.returnPct, 1)}% · 回撤 -${fmt(hold.maxDrawdown, 1)}%`,
    hold.returnPct >= 0,
  );
  const r = enhanced.reasons;
  const costNote = `成交：次根开盘 · 手续费 0.05% + 滑点 ${fmt(costs.slippage * 100, 2)}%`;
  const levNote = enhanced.levGate ? '' : ' · 1s/1m 周期 OI 只有 5 分钟粒度，杠杆闸门不参与';
  $('filterBreakdown').textContent =
    (enhanced.filtered
      ? `拦截原因（可重复计）：趋势 ${r.trend} · 波动 ${r.vol} · 量能 ${r.volume} · 资金流出 ${r.flow} · 杠杆过热 ${r.lev}`
      : '当前样本内没有被拦截的突破信号') + ` · ${costNote}${levNote}`;
  $('chartModeBadge').textContent =
    state.strategyMode === 'original'
      ? `原始：BB 上轨突破 + EMA200 · ${base.trades} 笔`
      : `4D 增强：EMA50/200 + BB + ATR + 资金流 + OI 杠杆闸门 · 已拦截 ${enhanced.filtered} 次假突破`;
  const d = state.derivatives,
    levOk = !Number.isFinite(macro.oi?.z) || macro.oi.z <= p.levCap;
  const liveGate =
    state.score >= 60 &&
    (d.oiDelta || 0) >= 0 &&
    (d.taker || 1) >= 1 &&
    Math.abs(d.funding || 0) < 0.0005 &&
    (d.ratio || 1) < 1.5 &&
    levOk;
  $('quantLiveGate').textContent = liveGate ? '实时闸门：允许偏多' : `实时闸门：等待确认${!levOk ? ' · 杠杆过热' : ''}`;
  $('quantLiveGate').style.color = liveGate ? 'var(--green)' : 'var(--amber)';
  draw4DSubchart(rows, series);
  drawEquity(base.curve, enhanced.curve);
}
const QUANT_DEFAULTS = { bbPeriod: 20, bbStd: 2, volExpansion: 1.05, trailAtr: 2.6, levCap: 1.8 };
const QUANT_FIELDS = [
  ['bbPeriodInput', 'bbPeriod', 'bbPeriodValue', value => `${value}`],
  ['bbStdInput', 'bbStd', 'bbStdValue', value => Number(value).toFixed(1)],
  ['volExpansionInput', 'volExpansion', 'volExpansionValue', value => `${Number(value).toFixed(2)}x`],
  ['trailAtrInput', 'trailAtr', 'trailAtrValue', value => `${Number(value).toFixed(1)}x`],
  ['levCapInput', 'levCap', 'levCapValue', value => `${Number(value).toFixed(2)}σ`],
];
function onQuantParamChange(key) {
  if (key === 'levCap') render4DKpis();
  if (state.candles.length) computeAndRender();
  scheduleHeatmap();
}
function initQuantWorkbench() {
  QUANT_FIELDS.forEach(([input, key, output, format]) =>
    $(input).addEventListener('input', event => {
      state.quantParams[key] = +event.target.value;
      $(output).textContent = format(event.target.value);
      onQuantParamChange(key);
    }),
  );
  $('resetQuantParams').onclick = () => {
    QUANT_FIELDS.forEach(([input, key, output, format]) => {
      state.quantParams[key] = QUANT_DEFAULTS[key];
      $(input).value = QUANT_DEFAULTS[key];
      $(output).textContent = format(QUANT_DEFAULTS[key]);
    });
    onQuantParamChange('levCap');
  };
}
function calculateEtfArbitrage() {
  const official = state.ibitOfficial,
    manualPrice = +$('etfPriceInput').value,
    btcPerShare = +$('btcPerShareInput').value,
    costBps = +$('etfCostInput').value,
    bufferBps = +$('etfBufferInput').value,
    btcPrice = +(state.ticker.BTCUSDT?.lastPrice || 0),
    etfPrice = official?.closingPrice || manualPrice,
    nav = official?.nav || (btcPrice && btcPerShare ? btcPrice * btcPerShare : 0);
  if (!etfPrice || !nav) {
    $('etfResult').textContent = '等待 ETF 市价与 NAV';
    $('etfSignal').textContent = 'NO SIGNAL';
    $('etfSignal').className = '';
    return;
  }
  const premium = (etfPrice / nav - 1) * 10000,
    net = Math.abs(premium) - costBps - bufferBps;
  $('etfResult').textContent =
    `NAV $${fmt(nav, 2)} · ${premium >= 0 ? '+' : ''}${fmt(premium, 1)} bps · 净 ${fmt(net, 1)} bps`;
  const signal =
    net > 0
      ? premium > 0
        ? '溢价：模拟买 BTC / 创设并卖 ETF'
        : '折价：模拟买 ETF / 赎回并卖 BTC'
      : '价差不足以覆盖成本';
  $('etfSignal').textContent = signal;
  $('etfSignal').className = net > 0 ? 'bull' : 'neutral';
}
async function loadAutomatedEtf() {
  try {
    const data = await getJSON('/api/strategy/ibit');
    state.ibitOfficial = data;
    $('etfPriceInput').value = data.closingPrice;
    $('etfAutoStatus').textContent = `AUTO LIVE · BLACKROCK · ${data.asOf}`;
    $('etfAutoStatus').className = 'auto-source live';
    calculateEtfArbitrage();
  } catch (error) {
    state.ibitOfficial = null;
    $('etfAutoStatus').textContent = 'AUTO OFFLINE · MANUAL FALLBACK';
    $('etfAutoStatus').className = 'auto-source offline';
    calculateEtfArbitrage();
  }
}
function calculatePairArbitrage() {
  const up = +$('upAskInput').value,
    down = +$('downAskInput').value,
    fees = +$('polyFeeInput').value / 100,
    latency = +$('latencyCostInput').value / 100;
  if (!up || !down) {
    $('pairResult').textContent = '等待双边报价';
    $('pairSignal').textContent = 'NO SIGNAL';
    $('pairSignal').className = '';
    return;
  }
  const raw = up + down,
    total = raw + fees + latency,
    profit = 1 - total,
    roi = (profit / total) * 100;
  $('pairResult').textContent =
    `成本 $${fmt(total, 3)} · 净 ${profit >= 0 ? '+' : ''}$${fmt(profit, 3)} · ${fmt(roi, 2)}%`;
  $('pairSignal').textContent = profit > 0 ? 'PAPER ARBITRAGE · 两腿必须同步成交' : 'NO EDGE · 成本或延迟已吞噬价差';
  $('pairSignal').className = profit > 0 ? 'bull' : 'bear';
}
function renderCrossVenue(index = 0) {
  const market = state.crossMarkets?.[index];
  if (!market) return;
  const p = market.poly,
    k = market.kalshi,
    extra = (+$('polyFeeInput').value + +$('latencyCostInput').value) / 100,
    costA = p.yesAsk + k.noAsk + extra,
    costB = k.yesAsk + p.noAsk,
    netA = 1 - costA,
    netB = 1 - (costB + extra),
    best = Math.max(netA, netB);
  $('venueQuotes').innerHTML =
    `<tr><td>Polymarket</td><td>${fmt(p.yesBid, 3)}</td><td>${fmt(p.yesAsk, 3)}</td><td>${fmt(p.noBid, 3)}</td><td>${fmt(p.noAsk, 3)}</td><td class="live">LIVE CLOB</td></tr><tr><td>Kalshi</td><td>${fmt(k.yesBid, 3)}</td><td>${fmt(k.yesAsk, 3)}</td><td>${fmt(k.noBid, 3)}</td><td>${fmt(k.noAsk, 3)}</td><td class="live">PUBLIC API</td></tr>`;
  $('routeAEdge').textContent = `${netA >= 0 ? '+' : ''}${fmt(netA * 100, 2)}¢`;
  $('routeACost').textContent = `组合成本 $${fmt(costA, 3)}`;
  $('routeBEdge').textContent = `${netB >= 0 ? '+' : ''}${fmt(netB * 100, 2)}¢`;
  $('routeBCost').textContent = `组合成本 $${fmt(costB + extra, 3)}`;
  $('crossVenueEdge').textContent = `${best >= 0 ? '+' : ''}${fmt(best * 100, 2)}¢`;
  $('crossVenueSignal').textContent = best > 0 ? 'PAPER ARBITRAGE' : 'NO SIGNAL';
  $('crossVenueSignal').style.color = best > 0 ? 'var(--green)' : 'var(--amber)';
  $('crossVenueReason').textContent =
    best > 0
      ? `匹配置信度 ${fmt(market.confidence * 100, 0)}%。理论净边际为正，但执行前仍须人工核对结算规则和双腿深度。`
      : `两条互补路径在计入费用与延迟后均无正净边际。匹配置信度 ${fmt(market.confidence * 100, 0)}%。`;
  $('upAskInput').value = p.yesAsk;
  $('downAskInput').value = k.noAsk;
  calculatePairArbitrage();
}
async function loadAutomatedPair() {
  try {
    const data = await getJSON('/api/strategy/polymarket-pairs');
    if (!data.markets?.length) throw new Error('No safely matched markets');
    state.crossMarkets = data.markets;
    $('crossMarketSelect').innerHTML = data.markets
      .map(
        (market, index) =>
          `<option value="${index}">${escapeHtml(market.title)} · MATCH ${fmt(market.confidence * 100, 0)}%</option>`,
      )
      .join('');
    $('crossMarketSelect').onchange = event => renderCrossVenue(+event.target.value);
    $('pairAutoStatus').textContent = `AUTO LIVE · ${data.markets.length} MATCHED MARKETS`;
    $('pairAutoStatus').className = 'auto-source live';
    renderCrossVenue(0);
  } catch (error) {
    state.crossMarkets = [];
    $('pairAutoStatus').textContent = 'AUTO OFFLINE · MANUAL FALLBACK';
    $('pairAutoStatus').className = 'auto-source offline';
    $('crossMarketSelect').innerHTML = '<option>跨平台数据不可用</option>';
    $('venueQuotes').innerHTML = '<tr><td colspan="6">Polymarket 或 Kalshi 公共接口不可达；未生成自动信号</td></tr>';
    $('crossVenueSignal').textContent = 'NO SIGNAL';
    $('crossVenueReason').textContent = '数据链路不完整，系统已失败关闭。';
  }
}
async function updateMakerModel() {
  try {
    const book = await getJSON(`${API}/depth?symbol=${state.symbol}&limit=20`),
      bids = book.bids.map(([price, size]) => [+price, +size]),
      asks = book.asks.map(([price, size]) => [+price, +size]),
      bestBid = bids[0][0],
      bestAsk = asks[0][0],
      bidDepth = bids.reduce((sum, row) => sum + row[1], 0),
      askDepth = asks.reduce((sum, row) => sum + row[1], 0),
      imbalance = (bidDepth - askDepth) / (bidDepth + askDepth),
      micro = (bestAsk * bids[0][1] + bestBid * asks[0][1]) / (bids[0][1] + asks[0][1]),
      inventory = +$('inventoryInput').value,
      spreadBps = +$('spreadInput').value,
      skewBps = +$('inventorySkewInput').value,
      fair = micro * (1 + imbalance * 0.0005 - ((inventory / 100) * skewBps) / 10000),
      modelBid = fair * (1 - spreadBps / 10000),
      modelAsk = fair * (1 + spreadBps / 10000),
      digits = fair > 1000 ? 2 : fair > 1 ? 4 : 6;
    $('bookImbalance').textContent = `${imbalance >= 0 ? '+' : ''}${fmt(imbalance * 100, 1)}%`;
    $('microPrice').textContent = `$${fmt(micro, digits)}`;
    $('makerResult').textContent = `$${fmt(modelBid, digits)} / $${fmt(fair, digits)} / $${fmt(modelAsk, digits)}`;
    $('makerSignal').textContent =
      Math.abs(inventory) > 70
        ? '库存接近上限 · 优先减仓'
        : imbalance > 0.25
          ? '买盘深度占优 · 报价轻微上移'
          : imbalance < -0.25
            ? '卖盘深度占优 · 报价轻微下移'
            : '双边报价 · 库存中性';
    $('makerSignal').className = Math.abs(inventory) > 70 ? 'bear' : 'neutral';
  } catch (error) {
    $('makerResult').textContent = '订单簿暂不可用';
    $('makerSignal').textContent = 'DATA RETRY';
    $('makerSignal').className = 'bear';
  }
}
async function updateMakerAutomation() {
  await updateMakerModel();
  const offline = $('makerResult').textContent.includes('不可用');
  $('makerAutoStatus').textContent = offline ? 'AUTO OFFLINE · RETRYING' : 'AUTO LIVE · BINANCE ORDER BOOK';
  $('makerAutoStatus').className = `auto-source ${offline ? 'offline' : 'live'}`;
}
function initStrategyLab() {
  ['etfPriceInput', 'btcPerShareInput', 'etfCostInput', 'etfBufferInput'].forEach(id =>
    $(id).addEventListener('input', () => {
      state.ibitOfficial = null;
      calculateEtfArbitrage();
    }),
  );
  ['upAskInput', 'downAskInput', 'polyFeeInput', 'latencyCostInput'].forEach(id =>
    $(id).addEventListener('input', calculatePairArbitrage),
  );
  ['spreadInput', 'inventorySkewInput', 'inventoryInput'].forEach(id =>
    $(id).addEventListener('input', () => {
      if (id === 'inventoryInput') $('inventoryValue').textContent = $('inventoryInput').value;
      updateMakerAutomation();
    }),
  );
  calculateEtfArbitrage();
  calculatePairArbitrage();
  loadAutomatedEtf();
  loadAutomatedPair();
  updateMakerAutomation();
  setInterval(calculateEtfArbitrage, 3000);
  setInterval(updateMakerAutomation, 15000);
  setInterval(loadAutomatedPair, 30000);
  setInterval(loadAutomatedEtf, 3600000);
}
function historyConfig(frame) {
  const map = {
    '1min': {
      derivative: '5m',
      candle: '1m',
      limit: 120,
      note: '1min：衍生品历史最细为 5min；价格与波动率使用 1min。',
    },
    '5min': { derivative: '5m', candle: '5m', limit: 500 },
    '15min': { derivative: '15m', candle: '15m', limit: 500 },
    '30min': { derivative: '30m', candle: '30m', limit: 500 },
    '1h': { derivative: '1h', candle: '1h', limit: 500 },
    '4h': { derivative: '4h', candle: '4h', limit: 500 },
    '12h': { derivative: '12h', candle: '12h', limit: 500 },
    '1day': { derivative: '1d', candle: '1d', limit: 365 },
    '1week': { derivative: '1d', candle: '1w', limit: 260, note: '1week：衍生品以日线样本计算，价格波动率使用周线。' },
    '1month': {
      derivative: '1d',
      candle: '1M',
      limit: 120,
      note: '1month：衍生品以日线样本计算，价格波动率使用月线。',
    },
    all: { derivative: '1d', candle: '1d', limit: 500, note: 'ALL：使用公开接口可取得的最近 500 个日线样本。' },
  };
  return map[frame] || map['1day'];
}
function percentile(values, current) {
  const clean = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (clean.length < 2) return 50;
  return Math.round((clean.filter(value => value <= current).length / clean.length) * 100);
}
function sparkPoints(values) {
  const clean = values.filter(Number.isFinite).slice(-80);
  if (clean.length < 2) return '0,28 100,28';
  const min = Math.min(...clean),
    max = Math.max(...clean),
    range = max - min || 1;
  return clean
    .map((value, index) => `${(index / (clean.length - 1)) * 100},${52 - ((value - min) / range) * 48}`)
    .join(' ');
}
function metricCard(metric) {
  const tone = metric.score >= 62 ? 'bull' : metric.score <= 38 ? 'bear' : 'neutral';
  return `<article class="percentile-card ${tone}" style="--percentile:${metric.percentile}%"><div class="percentile-head"><small>${metric.label}</small><b>${tone === 'bull' ? '偏多' : tone === 'bear' ? '风险' : '中性'}</b></div><div class="percentile-value"><strong>${metric.display}</strong><span>历史分位 ${metric.percentile}%</span></div><div class="percentile-track"><i></i></div><svg viewBox="0 0 100 56" preserveAspectRatio="none"><polyline points="${sparkPoints(metric.values)}"/></svg><p>${metric.reason}</p></article>`;
}
async function loadHistoryAnalytics() {
  const config = historyConfig(state.historyFrame),
    symbol = state.symbol;
  $('historyNote').textContent =
    config.note || '历史分位基于所选周期的最近公开样本；极端分位代表拥挤或异常，不等同于确定方向。';
  $('percentileGrid').innerHTML = '<div class="empty-market">LOADING HISTORICAL DISTRIBUTIONS…</div>';
  const requests = [
    getJSON(`${FDAPI}/openInterestHist?symbol=${symbol}&period=${config.derivative}&limit=${config.limit}`),
    getJSON(`${FAPI}/fundingRate?symbol=${symbol}&limit=500`),
    getJSON(`${FDAPI}/globalLongShortAccountRatio?symbol=${symbol}&period=${config.derivative}&limit=${config.limit}`),
    getJSON(`${FDAPI}/takerlongshortRatio?symbol=${symbol}&period=${config.derivative}&limit=${config.limit}`),
    getJSON(`${API}/klines?symbol=${symbol}&interval=${config.candle}&limit=${config.limit}`),
    getJSON(
      `${FDAPI}/basis?pair=${symbol}&contractType=PERPETUAL&period=${config.derivative}&limit=${Math.min(500, config.limit)}`,
    ),
  ];
  const [oiResult, fundingResult, ratioResult, takerResult, klineResult, basisResult] =
      await Promise.allSettled(requests),
    unwrap = result => (result.status === 'fulfilled' && Array.isArray(result.value) ? result.value : []),
    oiRows = unwrap(oiResult),
    fundingRows = unwrap(fundingResult),
    ratioRows = unwrap(ratioResult),
    takerRows = unwrap(takerResult),
    klineRows = unwrap(klineResult);
  const oiValues = oiRows.map(row => +row.sumOpenInterestValue),
    fundingValues = fundingRows.map(row => +row.fundingRate * 100),
    ratioValues = ratioRows.map(row => +row.longShortRatio),
    flowValues = takerRows.map(row => (+row.buySellRatio - 1) * 100),
    closes = klineRows.map(row => +row[4]),
    returns = closes.map((value, index) => (index ? Math.log(value / closes[index - 1]) : 0)).slice(1),
    volValues = returns.map((_, index) => {
      const sample = returns.slice(Math.max(0, index - 19), index + 1);
      return (
        Math.sqrt(sample.reduce((sum, value) => sum + value * value, 0) / sample.length) *
        Math.sqrt(periodsPerYear(config.candle)) *
        100
      );
    }),
    basisValues = unwrap(basisResult).map(row => (+row.basis / +row.indexPrice) * 100);
  const current = {
    oi: oiValues.at(-1) || state.derivatives.oiUsd || 0,
    funding: fundingValues.at(-1) ?? (state.derivatives.funding || 0) * 100,
    ratio: ratioValues.at(-1) || state.derivatives.ratio || 1,
    flow: flowValues.at(-1) ?? ((state.derivatives.taker || 1) - 1) * 100,
    vol: volValues.at(-1) || 0,
    basis: basisValues.at(-1) ?? 0,
  };
  const priceTrend = closes.length > 1 ? (closes.at(-1) - closes[0]) / closes[0] : 0,
    percentiles = {
      oi: percentile(oiValues, current.oi),
      funding: percentile(fundingValues, current.funding),
      ratio: percentile(ratioValues, current.ratio),
      flow: percentile(flowValues, current.flow),
      vol: percentile(volValues, current.vol),
      basis: percentile(basisValues, current.basis),
    };
  const scores = {
    oi: priceTrend >= 0 ? percentiles.oi : 100 - percentiles.oi,
    funding: clamp(80 - Math.max(0, percentiles.funding - 65) * 1.8 + (current.funding < 0 ? 8 : 0)),
    ratio: clamp(80 - Math.abs(percentiles.ratio - 45) * 1.1),
    flow: percentiles.flow,
    vol: clamp(85 - Math.max(0, percentiles.vol - 55) * 1.5),
    basis: clamp(80 - Math.max(0, percentiles.basis - 65) * 1.8 + (current.basis < 0 ? 8 : 0)),
  };
  const metrics = [
    {
      label: '未平仓合约 OI',
      display: current.oi ? `$${compact(current.oi)}` : '--',
      percentile: percentiles.oi,
      score: scores.oi,
      values: oiValues,
      reason:
        priceTrend >= 0
          ? '价格与 OI 同向时，高分位确认趋势，但极高值也意味着去杠杆风险。'
          : '价格走弱而 OI 偏高，说明空头增加或杠杆尚未出清。',
    },
    {
      label: '资金费率',
      display: `${fmt(current.funding, 4)}%`,
      percentile: percentiles.funding,
      score: scores.funding,
      values: fundingValues,
      reason:
        percentiles.funding > 80
          ? '正费率处于拥挤区，多头持仓成本与挤压风险较高。'
          : '费率未进入极端拥挤区，杠杆成本相对可控。',
    },
    {
      label: '多空账户比',
      display: fmt(current.ratio, 3),
      percentile: percentiles.ratio,
      score: scores.ratio,
      values: ratioValues,
      reason:
        percentiles.ratio > 80
          ? '多头账户过度集中，反向波动风险上升。'
          : percentiles.ratio < 20
            ? '空头账户拥挤，存在反向挤压机会。'
            : '账户结构处于正常历史区间。',
    },
    {
      label: '主动资金流',
      display: `${current.flow >= 0 ? '+' : ''}${fmt(current.flow, 2)}%`,
      percentile: percentiles.flow,
      score: scores.flow,
      values: flowValues,
      reason: current.flow > 0 ? '主动买单占优，短线资金动能偏多。' : '主动卖单占优，资金动能偏弱。',
    },
    {
      label: '实现波动率',
      display: `${fmt(current.vol, 1)}%`,
      percentile: percentiles.vol,
      score: scores.vol,
      values: volValues,
      reason: percentiles.vol > 80 ? '波动率处于极端区，建议降低仓位与杠杆。' : '波动环境尚未进入历史极端区。',
    },
    {
      label: '永续基差',
      display: `${current.basis >= 0 ? '+' : ''}${fmt(current.basis, 3)}%`,
      percentile: percentiles.basis,
      score: scores.basis,
      values: basisValues,
      reason:
        percentiles.basis > 80
          ? '永续溢价处于历史高位，多头追价意愿强，回落时易出现多头踩踏。'
          : current.basis < 0
            ? '永续贴水，空头情绪占优，存在空头回补的可能。'
            : '基差处于历史正常区间。',
    },
  ];
  $('percentileGrid').innerHTML = metrics.map(metricCard).join('');
  const validScores = metrics.map(metric => metric.score),
    investment = Math.round(validScores.reduce((sum, value) => sum + value, 0) / validScores.length),
    key = investment >= 65 ? 'bull' : investment <= 40 ? 'bear' : 'neutral';
  $('investmentScore').textContent = investment;
  $('investmentSignal').textContent =
    investment >= 65 ? '具备分批配置条件' : investment <= 40 ? '当前不宜追涨' : '保持观望 / 小仓位';
  $('investmentSignal').style.color = key === 'bull' ? 'var(--green)' : key === 'bear' ? 'var(--red)' : 'var(--amber)';
  $('investmentReason').textContent =
    investment >= 65
      ? '资金动能、杠杆结构与风险环境整体有利，但仍建议分批而非一次性入场。'
      : investment <= 40
        ? '杠杆拥挤、卖方资金或高波动因素占优，等待风险分位回落。'
        : '多空指标尚未形成一致优势，等待主动资金与趋势进一步确认。';
}
function renderWatchlist() {
  watchAssets.forEach(asset => {
    const symbol = `${asset}USDT`,
      ticker = state.ticker[symbol],
      button = document.querySelector(`.watch-asset[data-symbol="${symbol}"]`);
    if (!button) return;
    const price = button.querySelector('span'),
      change = button.querySelector('em');
    if (ticker) {
      const value = +ticker.lastPrice,
        delta = +ticker.priceChangePercent;
      price.textContent = `$${fmt(value, value >= 100 ? 2 : value >= 1 ? 3 : 5)}`;
      change.textContent = `${delta >= 0 ? '+' : ''}${fmt(delta)}%`;
      change.style.color = delta >= 0 ? 'var(--green)' : 'var(--red)';
    }
    button.classList.toggle('active', state.symbol === symbol);
  });
}
function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}
function tradeDirection(title, outcome, side) {
  const text = `${title} ${outcome}`.toLowerCase(),
    out = String(outcome || '').toLowerCase();
  let direction = 0;
  if (/\b(up|higher|above|over|rise|increase|yes)\b/.test(out)) direction = 1;
  if (/\b(down|lower|below|under|fall|decrease|no)\b/.test(out)) direction = -1;
  if (out === 'yes' && /fall|drop|dip|below|under|crash|decline|down|lower/.test(title.toLowerCase())) direction = -1;
  if (out === 'no' && /fall|drop|dip|below|under|crash|decline|down|lower/.test(title.toLowerCase())) direction = 1;
  if (!direction && /bull|rise|above|reach|hit|higher/.test(text)) direction = 1;
  if (!direction && /bear|fall|below|drop|lower/.test(text)) direction = -1;
  return String(side).toUpperCase() === 'SELL' ? -direction : direction;
}
async function loadWhaleTrades() {
  // Always via the server: the page's CSP only allows same-origin requests, and the server caches it for 15 s.
  return getJSON('/api/polymarket/trades');
}
async function loadPredictions() {
  try {
    const trades = await loadWhaleTrades();
    const crypto =
        /bitcoin|btc|ethereum|eth|crypto|solana|sol|xrp|binance|bnb|sui|near|tron|trx|worldcoin|wld|zcash|zec|hyperliquid|hype/i,
      whales = (Array.isArray(trades) ? trades : [])
        .map(trade => {
          const title = trade.title || trade.question || '',
            notional = +(trade.size || 0) * +(trade.price || 0),
            direction = tradeDirection(title, trade.outcome, trade.side);
          return { ...trade, title, notional, direction };
        })
        .filter(trade => crypto.test(trade.title) && trade.notional >= 5000 && trade.direction !== 0)
        .sort((a, b) => b.notional - a.notional);
    if (!whales.length) {
      state.polyScore = 50;
      $('predictionMarkets').innerHTML =
        '<div class="empty-market">ONLINE · NO ≥ $5K CRYPTO WHALE TRADES IN CURRENT WINDOW</div>';
      $('polyScore').textContent = '50';
      $('polySignal').className = 'poly-signal neutral';
      $('polySignal').textContent = dict[state.language].neutral;
      updatePredictionDecision();
      return;
    }
    renderPredictionMarkets(whales.slice(0, 12));
    const gross = whales.reduce((sum, t) => sum + t.notional, 0),
      net = whales.reduce((sum, t) => sum + t.notional * t.direction, 0);
    state.polyScore = Math.round(clamp(50 + (net / gross) * 50));
    updatePredictionDecision();
  } catch (error) {
    console.warn('Polymarket whale feed unavailable', error);
    $('predictionMarkets').innerHTML =
      '<div class="empty-market">POLYMARKET API UNAVAILABLE · CHECK NETWORK / VPN · AUTO RETRY</div>';
    $('polySignal').textContent = 'OFFLINE';
    setTimeout(loadPredictions, 60000);
  }
}
function renderPredictionMarkets(trades) {
  $('predictionMarkets').innerHTML = trades
    .map(trade => {
      const wallet = String(trade.proxyWallet || trade.name || 'ANONYMOUS'),
        side = trade.direction > 0 ? 'BULL' : 'BEAR',
        time = trade.timestamp ? new Date(+trade.timestamp * 1000).toLocaleTimeString() : '';
      return `<div class="market-row whale-${side.toLowerCase()}"><div><p>${escapeHtml(trade.title)}</p><small>${escapeHtml(wallet.slice(0, 6))}…${escapeHtml(wallet.slice(-4))} · ${escapeHtml(trade.side)} ${escapeHtml(trade.outcome || '')} · ${time}</small></div><strong>${side}</strong><span>$${compact(trade.notional)}</span></div>`;
    })
    .join('');
}
function escapeHtml(value) {
  const node = document.createElement('div');
  node.textContent = value;
  return node.innerHTML;
}
function updatePredictionDecision() {
  if (state.polyScore === null) return;
  const polyKey = state.polyScore >= 62 ? 'bull' : state.polyScore <= 38 ? 'bear' : 'neutral';
  $('polyScore').textContent = state.polyScore;
  $('polySignal').className = `poly-signal ${polyKey}`;
  $('polySignal').textContent = dict[state.language][polyKey];
  if (state.score === null) return;
  const cross = Math.round(state.score * 0.75 + state.polyScore * 0.25),
    key = cross >= 65 ? 'bull' : cross <= 35 ? 'bear' : 'neutral';
  $('crossScore').textContent = cross;
  $('crossSignal').textContent = dict[state.language][key];
  $('crossSignal').style.color = key === 'bull' ? 'var(--green)' : key === 'bear' ? 'var(--red)' : 'var(--amber)';
  const aligned = (state.score >= 60 && state.polyScore >= 60) || (state.score <= 40 && state.polyScore <= 40),
    reasons = {
      zh: aligned
        ? '技术面与 Polymarket 大资金方向一致，信号可信度增强。'
        : '技术面与鲸鱼资金方向存在分歧，降低仓位并等待确认。',
      en: aligned
        ? 'Technicals and Polymarket whale flow agree, strengthening confidence.'
        : 'Technicals and whale flow diverge; reduce size and await confirmation.',
      id: aligned
        ? 'Teknikal dan arus whale Polymarket searah, meningkatkan keyakinan.'
        : 'Teknikal dan arus whale berbeda; kurangi posisi dan tunggu konfirmasi.',
    };
  $('crossReason').textContent = reasons[state.language];
}
function applyLiveKline(row, closed) {
  if (state.frame === '45m') {
    if (closed) loadCandles();
    return;
  }
  const last = state.candles.at(-1);
  if (last?.t === row.t) state.candles[state.candles.length - 1] = row;
  else if (!last || row.t > last.t) {
    state.candles.push(row);
    state.candles = state.candles.slice(-BACKTEST_BARS);
  }
  computeAndRender();
  $('updatedAt').textContent = new Date().toLocaleTimeString();
}
function stopKlineFeed() {
  state.socket?.close();
  state.socket = null;
  clearInterval(state.klinePoll);
  state.klinePoll = null;
  clearTimeout(state.klineWatchdog);
}
// Fallback when the network path drops Server-Sent Events (e.g. Cloudflare quick tunnels): poll the last 2 klines.
function startKlinePolling(symbol, frame) {
  stopKlineFeed();
  const poll = async () => {
    try {
      const rows = (await getJSON(`${API}/klines?symbol=${symbol}&interval=${frame}&limit=2`)).map(parseKline);
      if (symbol !== state.symbol) return;
      $('connectionText').textContent = 'LIVE · POLL';
      setDiagnostic('websocket', 'online', '3s', `${symbol} ${frame} K 线轮询（当前网络不支持推送）`);
      const prev = state.candles.at(-1)?.t;
      rows.forEach(row => applyLiveKline(row, prev !== undefined && row.t > prev));
    } catch {}
  };
  poll();
  state.klinePoll = setInterval(poll, 3000);
}
function connectSocket() {
  stopKlineFeed();
  const symbol = state.symbol,
    frame = supported.has(state.frame) ? state.frame : state.frame === '45m' ? '15m' : '1m',
    started = performance.now();
  const stream = new EventSource(`/bstream/kline?symbol=${symbol}&interval=${frame}`);
  state.socket = stream;
  let first = true;
  state.klineWatchdog = setTimeout(() => {
    if (first && stream === state.socket) startKlinePolling(symbol, frame);
  }, 8000);
  stream.onmessage = e => {
    if (stream !== state.socket) return;
    if (first) {
      first = false;
      clearTimeout(state.klineWatchdog);
      $('connectionText').textContent = 'LIVE';
      setDiagnostic(
        'websocket',
        'online',
        `${Math.round(performance.now() - started)}ms`,
        `${symbol} kline_${frame}（服务器中转）`,
      );
    }
    const k = JSON.parse(e.data).k;
    applyLiveKline({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, q: +k.q, tb: +k.Q }, k.x);
  };
  stream.onerror = () => {
    if (stream === state.socket && !first) {
      $('connectionText').textContent = 'RECONNECTING';
      setDiagnostic('websocket', 'offline', 'ERR', 'K 线推送中断，浏览器会自动重连');
    }
  };
}
function initHeaderTools() {
  const open = id => {
      $(id).hidden = false;
    },
    close = id => {
      $(id).hidden = true;
    };
  $('diagnosticsBtn').onclick = () => {
    renderDiagnostics();
    open('diagnosticsModal');
  };
  $('pineExportBtn').onclick = () => {
    $('pineCode').textContent = generatePineV6();
    $('copyStatus').textContent = '可复制至 TradingView Pine Editor';
    open('pineModal');
  };
  document
    .querySelectorAll('[data-close-modal]')
    .forEach(button => (button.onclick = () => close(button.dataset.closeModal)));
  document.querySelectorAll('.terminal-modal').forEach(modal =>
    modal.addEventListener('click', event => {
      if (event.target === modal) modal.hidden = true;
    }),
  );
  addEventListener('keydown', event => {
    if (event.key === 'Escape') document.querySelectorAll('.terminal-modal').forEach(modal => (modal.hidden = true));
  });
  $('copyPine').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('pineCode').textContent);
      $('copyStatus').textContent = '已复制到剪贴板';
    } catch {
      $('copyStatus').textContent = '复制失败，请手动选择代码';
    }
  };
  $('retryDiagnostics').onclick = () => {
    Object.values(state.diagnostics).forEach(d => {
      d.status = 'checking';
      d.latency = '--';
    });
    renderDiagnostics();
    loadMarket();
    loadDerivatives();
    loadCandles();
    connectSocket();
    connectTickFeed();
    loadMacroTelemetry();
    loadAutomatedEtf();
    loadAutomatedPair();
  };
}
function selectSymbol(symbol) {
  state.symbol = symbol;
  state.lastSignal = null;
  state.derivatives = {};
  state.radarRows = {};
  document.querySelectorAll('.asset').forEach(x => x.classList.toggle('active', x.dataset.symbol === symbol));
  renderWatchlist();
  $('chartTitle').textContent = `${symbol.replace('USDT', '')} / USDT`;
  $('chartCoin').textContent = symbol.startsWith('BTC') ? '₿' : '◆';
  $('chartCoin').className = `coin mini ${symbol.startsWith('BTC') ? 'btc' : 'eth'}`;
  state.view.offsetBars = 0;
  macro.oi = null;
  macro.basis = null;
  macro.flow = null;
  macro.frameOI = null;
  heat.selected = symbol;
  renderHeatmap();
  loadCandles();
  loadDerivatives();
  loadHistoryAnalytics();
  loadMtfRadar();
  connectSocket();
  connectTickFeed();
  loadMacroTelemetry();
}
function init() {
  frames.forEach(f => {
    const b = document.createElement('button');
    b.textContent = f;
    b.className = f === state.frame ? 'active' : '';
    b.onclick = () => {
      state.frame = f;
      document.querySelectorAll('.timeframes button').forEach(x => x.classList.toggle('active', x === b));
      loadCandles();
      connectSocket();
    };
    $('timeframes').appendChild(b);
  });
  historyFrames.forEach(frame => {
    const button = document.createElement('button');
    button.textContent = frame;
    button.className = frame === state.historyFrame ? 'active' : '';
    button.onclick = () => {
      state.historyFrame = frame;
      document
        .querySelectorAll('.history-periods button')
        .forEach(item => item.classList.toggle('active', item === button));
      loadHistoryAnalytics();
    };
    $('historyPeriods').appendChild(button);
  });
  watchAssets.forEach(asset => {
    const button = document.createElement('button');
    button.className = 'watch-asset';
    button.dataset.symbol = `${asset}USDT`;
    button.innerHTML = `<b>${asset}</b><span>--</span><em>--</em>`;
    button.onclick = () => selectSymbol(button.dataset.symbol);
    $('watchlist').appendChild(button);
  });
  document.querySelectorAll('.asset').forEach(x => (x.onclick = () => selectSymbol(x.dataset.symbol)));
  $('language').onchange = e => translate(e.target.value);
  $('notifyBtn').onclick = () => Notification.requestPermission();
  $('clearAlerts').onclick = () => {
    $('alertFeed').innerHTML = '';
  };
  document.querySelectorAll('[data-scroll]').forEach(x => (x.onclick = () => $(x.dataset.scroll).scrollIntoView()));
  initHeaderTools();
  initChartInteraction();
  renderDiagnostics();
  addAlert('neutral', 'Bluetraders monitoring engine initialized');
  initHeatmap();
  initCycle();
  loadMarket().then(() => {
    loadDerivatives();
    loadHistoryAnalytics();
    loadMacroTelemetry();
  });
  connectTickFeed();
  setInterval(tickClock, 1000);
  tickClock();
  setInterval(loadMacroTelemetry, 60000);
  loadCandles();
  loadMtfRadar();
  connectSocket();
  setInterval(loadMarket, 15000);
  setInterval(loadDerivatives, 30000);
  setInterval(updateTradePlan, 3000);
  setInterval(loadHistoryAnalytics, 300000);
  setInterval(loadMtfRadar, 300000);
  addEventListener('resize', () => state.candles.length && computeAndRender());
}
init();
initQuantWorkbench();
initStrategyLab();
