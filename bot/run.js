// 0xKia Bot — paper trading service. Runs as its own process (systemd unit bluetraders-bot) next to the dashboard.
//   node bot/run.js            run forever: one decision a few seconds after every 1h bar closes
//   node bot/run.js --once     run a single cycle and exit
//   node bot/run.js --reset    start over with fresh capital (the old state is archived, not deleted)
// State is a JSON file (BOT_STATE, default data/bot-state.json); the dashboard reads it through GET /api/bot.
// The dashboard can never place or cancel anything. Manual controls (pause / resume / close all) come from
// data/bot-control.json, written over SSH — see README.
// Paper mode only: there is no order-placing code and no API key anywhere.

const fs = require('fs');
const path = require('path');
const { bt, fx } = require('./lib');
const engine = require('./engine');

const SYMBOLS = ['BTC', 'ETH', 'SUI', 'SOL', 'ZEC', 'NEAR', 'XRP', 'BNB', 'HYPE', 'TRX', 'WLD'].map(a => `${a}USDT`);
const CAPITAL = Number(process.env.BOT_CAPITAL || 10000);
const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = process.env.BOT_STATE || path.join(DATA_DIR, 'bot-state.json');
const CONTROL_FILE = path.join(DATA_DIR, 'bot-control.json');
const SPOT = 'https://api.binance.com/api/v3';
const FAPI = 'https://fapi.binance.com/fapi/v1';
const FDATA = 'https://fapi.binance.com/futures/data';
const HOUR = 36e5;
const BAR_DELAY = 8000; // decide 8 s after the close so Binance has published the bar
const STALE_AFTER = 10 * 60000; // a bar that closed longer ago than this is not traded on
const FACTOR_EVERY = 4 * HOUR; // the factor decision is slow to change and costs ~1 s per frame
const FACTOR_BARS = 5000;

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  for (let k = 1; ; k++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Bluetraders-0xKia/1.0' } });
      if (res.status === 429 || res.status === 418) throw new Error(`rate limited ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      if (k >= tries) throw new Error(`${url.replace(/\?.*/, '')}: ${error.message}`);
      await sleep(1000 * k);
    }
  }
}
// Closed klines only (the open bar is dropped), oldest first.
async function klines(symbol, interval, count, now) {
  let rows = [],
    endTime = null;
  while (rows.length < count + 1) {
    const page = await getJSON(`${SPOT}/klines?symbol=${symbol}&interval=${interval}&limit=1000${endTime ? `&endTime=${endTime}` : ''}`);
    if (!page.length) break;
    rows = page.map(bt.parseKline).concat(rows);
    if (page.length < 1000) break;
    endTime = page[0][0] - 1;
  }
  const span = bt.FRAME_MS[interval];
  return rows.filter(r => r.t + span <= now).slice(-count);
}
const list = (v, f) => (Array.isArray(v) ? v.map(f).sort((a, b) => a.t - b.t) : []);

async function loadSymbol(symbol, state, now) {
  const [rows, oiRows, premium, fundingRows, rows4h] = await Promise.all([
    klines(symbol, '1h', bt.BACKTEST_BARS, now),
    getJSON(`${FDATA}/openInterestHist?symbol=${symbol}&period=1h&limit=500`).catch(() => []),
    getJSON(`${FAPI}/premiumIndex?symbol=${symbol}`),
    getJSON(`${FAPI}/fundingRate?symbol=${symbol}&limit=20`).catch(() => []),
    klines(symbol, '4h', 260, now),
  ]);
  const coins = list(oiRows, r => ({ t: +r.timestamp, oi: +r.sumOpenInterest })),
    oiPoints = coins.map((p, i) => ({ ...p, z: bt.zScore(coins.map(c => c.oi), i, 50) })),
    series = bt.quantSeries(rows, state.params, oiPoints, '1h'),
    c4 = rows4h.map(r => r.c),
    e50 = ema(c4, 50),
    e200 = ema(c4, 200),
    last = c4.length - 1,
    up = last >= 199 && c4[last] > e50[last] && e50[last] > e200[last];
  return {
    rows,
    series,
    price: Number(premium.markPrice),
    funding: list(fundingRows, r => ({ t: +r.fundingTime, rate: +r.fundingRate, mark: +r.markPrice || Number(premium.markPrice) })),
    trend4h: {
      up,
      detail:
        last >= 199
          ? `${up ? '多头排列' : '非多头排列'}（4h 收盘 ${c4[last].toPrecision(6)} / EMA50 ${e50[last].toPrecision(6)} / EMA200 ${e200[last].toPrecision(6)}）`
          : '4h 数据不足',
    },
    barClose: rows.length ? rows.at(-1).t + HOUR : null,
  };
}

// Same factor decision the dashboard shows (15m / 1h / 4h, kline factors, 5000 bars), recomputed every few hours.
async function refreshFactorDecision(state, symbol, now) {
  const s = state.symbols[symbol];
  if (s.veto && now - s.veto.at < FACTOR_EVERY) return;
  const entries = [];
  for (const frame of fx.FX_DECISION_FRAMES) {
    try {
      const rows = await klines(symbol, frame, FACTOR_BARS, now);
      entries.push({ frame, result: fx.fxAnalyze(rows, null, frame, { horizon: fx.FX_DECISION_HORIZON, scope: 'kline', slippage: bt.slippageFor(symbol) }) });
    } catch (error) {
      entries.push({ frame, error: error.message });
    }
  }
  const d = fx.fxDecision(entries);
  s.veto = { key: d.key, label: d.label, score: d.score, reason: d.reason, at: now, frames: d.frames.map(f => ({ frame: f.frame, status: f.status, signal: f.signal })) };
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE); // atomic: the dashboard never reads a half-written file
}
function loadOrCreate(now) {
  const state = readJSON(STATE_FILE);
  if (state && state.version === 2) return state;
  if (state) fs.renameSync(STATE_FILE, `${STATE_FILE}.v${state.version || 1}-${now}.bak`);
  log(`starting new paper account with $${CAPITAL}`);
  return engine.createState({ symbols: SYMBOLS, capital: CAPITAL, now });
}
// data/bot-control.json = { "id": "<anything unique>", "action": "pause" | "resume" | "flatten", "reason": "..." }
async function applyControl(state, now) {
  const c = readJSON(CONTROL_FILE);
  if (!c || c.id === state.controlId) return;
  state.controlId = c.id;
  const note = (type, msg) => state.events.unshift({ t: now, symbol: null, type, msg });
  if (c.action === 'pause') {
    state.paused = true;
    state.pauseReason = c.reason || '手动暂停';
    note('PAUSE', `手动暂停开新仓：${state.pauseReason}`);
  } else if (c.action === 'resume') {
    state.paused = false;
    state.pauseReason = null;
    state.peak = engine.portfolioEquity(state); // the drawdown guard restarts from here
    note('RESUME', '恢复开新仓');
  } else if (c.action === 'flatten') {
    const prices = {};
    for (const symbol of Object.keys(state.positions))
      prices[symbol] = Number((await getJSON(`${FAPI}/premiumIndex?symbol=${symbol}`)).markPrice);
    engine.flattenAll(state, prices, now);
    state.paused = true;
    state.pauseReason = c.reason || '手动全部平仓';
    note('PAUSE', `全部平仓并暂停：${state.pauseReason}`);
  }
  log('control applied', c.action);
}

// Run fn over items with at most `limit` in flight.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const k = next++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

async function cycle() {
  const started = Date.now(),
    state = loadOrCreate(started);
  await applyControl(state, started);
  // 1. trade first: load every symbol's bars, decide, save
  const market = {},
    errors = [];
  await pool(SYMBOLS, 4, async symbol => {
    try {
      market[symbol] = await loadSymbol(symbol, state, started);
    } catch (error) {
      market[symbol] = { error: error.message };
      errors.push(`${symbol}: ${error.message}`);
    }
  });
  const now = Date.now();
  // a signal is only acted on if its bar closed recently (not after a long outage or restart)
  for (const m of Object.values(market)) if (!m.error) m.actionable = m.barClose !== null && now - m.barClose <= STALE_AFTER;
  const events = engine.step(state, market, now);
  if (errors.length) state.events.unshift({ t: now, symbol: null, type: 'ERROR', msg: `数据获取失败：${errors.join('；')}` });
  state.lastRun = { at: now, took: now - started, errors };
  saveState(state);
  const s = engine.summary(state);
  log(`equity $${s.equity.toFixed(2)} (${s.returnPct.toFixed(2)}%) · open ${s.open} · gross ${s.gross.toFixed(2)}x · events ${events.length} · ${((now - started) / 1000).toFixed(1)}s${errors.length ? ` · errors ${errors.length}` : ''}`);
  for (const e of events.filter(e => e.type !== 'FILTER')) log(e.type, e.symbol || '', e.msg);
  // 2. then refresh the slow factor decisions for the next bars (re-read state: a control may not race us, but be safe)
  const t0 = Date.now();
  let refreshed = 0;
  for (const symbol of SYMBOLS) {
    const before = state.symbols[symbol].veto;
    try {
      await refreshFactorDecision(state, symbol, Date.now());
    } catch (error) {
      log('factor decision failed', symbol, error.message);
    }
    if (state.symbols[symbol].veto !== before) refreshed++;
  }
  if (refreshed) {
    saveState(state);
    log(`factor decisions refreshed for ${refreshed} symbols in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--reset')) {
    const old = readJSON(STATE_FILE);
    if (old) fs.renameSync(STATE_FILE, `${STATE_FILE}.reset-${Date.now()}.bak`);
    log('state archived; a new account starts on the next cycle');
    if (!args.has('--once')) return;
  }
  if (args.has('--once')) return cycle();
  log(`0xKia Bot paper trading · ${SYMBOLS.length} symbols · 1h · state ${STATE_FILE}`);
  await cycle().catch(error => log('cycle failed', error.stack || error.message));
  for (;;) {
    const wait = HOUR - (Date.now() % HOUR) + BAR_DELAY;
    await sleep(wait);
    await cycle().catch(error => log('cycle failed', error.stack || error.message));
  }
}

if (require.main === module)
  main().catch(error => {
    log(error.stack || error.message);
    process.exit(1);
  });
