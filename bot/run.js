// 0xKia Bot — paper trading service. Runs as its own process (systemd unit bluetraders-bot) next to the dashboard.
//
// Two separate $10,000 paper accounts:
//   main    trend book: 1h bars, long only, needs a 4h uptrend. Decides a few seconds after every 1h close.
//   scalp   shadow account for short-term trading: 5m bars, long and short in the direction of the 1h trend.
//           Live price is checked every minute and a stop that is crossed closes the position at once.
//           Kept apart from the main account until it proves itself on new data (it lost money in replay).
//
//   node bot/run.js            run forever
//   node bot/run.js --once     one main cycle and one scalp cycle, then exit
//   node bot/run.js --reset    archive both accounts (nothing is deleted) and start over on the next cycle
// State: BOT_DATA_DIR/bot-state.json and bot-scalp-state.json; the dashboard reads them through GET /api/bot.
// Manual controls (pause / resume / flatten) come from BOT_DATA_DIR/bot-control.json and apply to both accounts.
// Paper mode only: there is no order-placing code and no API key anywhere.

const fs = require('fs');
const path = require('path');
const { bt, fx } = require('./lib');
const engine = require('./engine');

// MSTR and CRCL are equity perpetuals with no Binance spot market: their klines come from USD-M futures.
const FUTURES_ONLY = new Set(['MSTRUSDT', 'CRCLUSDT']);
const SYMBOLS = ['BTC', 'ETH', 'SUI', 'SOL', 'ZEC', 'NEAR', 'XRP', 'BNB', 'HYPE', 'TRX', 'WLD', 'MSTR', 'CRCL'].map(a => `${a}USDT`);
const CAPITAL = Number(process.env.BOT_CAPITAL || 10000);
const DATA_DIR = process.env.BOT_DATA_DIR || path.join(__dirname, '..', 'data');
const MAIN_FILE = process.env.BOT_STATE || path.join(DATA_DIR, 'bot-state.json');
const SCALP_FILE = path.join(path.dirname(MAIN_FILE), 'bot-scalp-state.json');
const CONTROL_FILE = path.join(DATA_DIR, 'bot-control.json');
const SPOT = 'https://api.binance.com/api/v3';
const FAPI = 'https://fapi.binance.com/fapi/v1';
const FDATA = 'https://fapi.binance.com/futures/data';
const MIN = 60000;
const HOUR = 36e5;
const TICK_DELAY = 6000; // run 6 s after each minute so Binance has published the bar that just closed
const MAIN_STALE = 10 * MIN; // a 1h bar that closed longer ago than this is not traded on
const SCALP_STALE = 2 * MIN; // same for a 5m bar
const FACTOR_EVERY = 4 * HOUR; // the factor decision is slow to change and costs ~1 s per frame
const FACTOR_BARS = 5000;
const MAIN_BOOKS = engine.BOOKS.filter(b => b.key === 'trend');
const SCALP_BOOKS = engine.BOOKS.filter(b => b.key === 'scalp');

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  for (let k = 1; ; k++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Bluetraders-0xKia/1.1' } });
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
    const limit = Math.min(1000, count + 1 - rows.length);
    const base = FUTURES_ONLY.has(symbol) ? FAPI : SPOT,
      page = await getJSON(`${base}/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${endTime ? `&endTime=${endTime}` : ''}`);
    if (!page.length) break;
    rows = page.map(bt.parseKline).concat(rows);
    if (page.length < limit) break;
    endTime = page[0][0] - 1;
  }
  const span = bt.FRAME_MS[interval];
  return rows.filter(r => r.t + span <= now).slice(-count);
}
const list = (v, f) => (Array.isArray(v) ? v.map(f).sort((a, b) => a.t - b.t) : []);
function trendOf(rows, frame) {
  const c = rows.map(r => r.c),
    e50 = ema(c, 50),
    e200 = ema(c, 200),
    k = c.length - 1;
  if (k < 199) return { up: false, down: false, detail: `${frame} 数据不足` };
  const up = c[k] > e50[k] && e50[k] > e200[k],
    down = c[k] < e50[k] && e50[k] < e200[k];
  return {
    up,
    down,
    detail: `${up ? '多头排列' : down ? '空头排列' : '无明确排列'}（${frame} 收盘 ${c[k].toPrecision(6)} / EMA50 ${e50[k].toPrecision(6)} / EMA200 ${e200[k].toPrecision(6)}）`,
  };
}
async function fundingOf(symbol, mark) {
  const rows = await getJSON(`${FAPI}/fundingRate?symbol=${symbol}&limit=5`).catch(() => []);
  return list(rows, r => ({ t: +r.fundingTime, rate: +r.fundingRate, mark: +r.markPrice || mark }));
}
// Live perpetual mark prices for all our symbols in one request.
async function markPrices() {
  const rows = await getJSON(`${FAPI}/premiumIndex`),
    out = {};
  for (const r of rows) if (SYMBOLS.includes(r.symbol)) out[r.symbol] = Number(r.markPrice);
  return out;
}

/* ---------- market data per account ---------- */
async function loadMain(symbol, state, now, mark) {
  const [rows, oiRows, rows4h, funding] = await Promise.all([
    klines(symbol, '1h', bt.BACKTEST_BARS, now),
    getJSON(`${FDATA}/openInterestHist?symbol=${symbol}&period=1h&limit=500`).catch(() => []),
    klines(symbol, '4h', 260, now),
    fundingOf(symbol, mark),
  ]);
  const coins = list(oiRows, r => ({ t: +r.timestamp, oi: +r.sumOpenInterest })),
    oiPoints = coins.map((p, i) => ({ ...p, z: bt.zScore(coins.map(c => c.oi), i, 50) }));
  return {
    price: mark,
    funding,
    trend: { '4h': trendOf(rows4h, '4h') },
    bars: { '1h': { rows, series: bt.quantSeries(rows, state.params, oiPoints, '1h'), close: rows.length ? rows.at(-1).t + HOUR : null } },
  };
}
async function loadScalp(symbol, state, now, mark) {
  const [rows, rows1h, funding] = await Promise.all([klines(symbol, '5m', 1000, now), klines(symbol, '1h', 260, now), fundingOf(symbol, mark)]);
  return {
    price: mark,
    funding,
    trend: { '1h': trendOf(rows1h, '1h') },
    bars: { '5m': { rows, series: bt.quantSeries(rows, state.params, [], '5m'), close: rows.length ? rows.at(-1).t + 5 * MIN : null } },
  };
}
async function loadAll(loader, state, now, marks, staleAfter) {
  const market = {},
    errors = [];
  await pool(SYMBOLS, 4, async symbol => {
    try {
      if (!Number.isFinite(marks[symbol])) throw new Error('no mark price');
      market[symbol] = await loader(symbol, state, now, marks[symbol]);
    } catch (error) {
      market[symbol] = { error: error.message };
      errors.push(`${symbol}: ${error.message}`);
    }
  });
  // a signal is only acted on if its bar closed recently (not after a long outage or restart)
  const at = Date.now();
  for (const m of Object.values(market))
    for (const b of Object.values(m.bars || {})) b.actionable = b.close !== null && at - b.close <= staleAfter;
  return { market, errors };
}
// Run fn over items with at most `limit` in flight.
async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

// Same factor decision the dashboard shows (15m / 1h / 4h, kline factors, 5000 bars), recomputed every few hours.
async function refreshFactorDecision(state, symbol, now) {
  const s = state.symbols[symbol];
  if (s.veto && now - s.veto.at < FACTOR_EVERY) return false;
  const entries = [];
  for (const frame of fx.FX_DECISION_FRAMES) {
    try {
      const rows = await klines(symbol, frame, FACTOR_BARS, now);
      entries.push({ frame, result: fx.fxAnalyze(rows, null, frame, { horizon: fx.FX_DECISION_HORIZON, scope: 'kline', slippage: bt.slippageFor(symbol) }) });
    } catch (error) {
      entries.push({ frame, error: error.message });
    }
    await sleep(0); // let the minute ticks run between frames
  }
  const d = fx.fxDecision(entries);
  s.veto = { key: d.key, label: d.label, score: d.score, reason: d.reason, at: now, frames: d.frames.map(f => ({ frame: f.frame, status: f.status, signal: f.signal })) };
  return true;
}

/* ---------- state files ---------- */
function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file); // atomic: the dashboard never reads a half-written file
}
function loadOrCreate(file, books, now) {
  const state = readJSON(file);
  if (state?.version === 2 || state?.version === 3) {
    let next = state;
    if (state.version === 2) {
      fs.copyFileSync(file, `${file}.v2-${now}.bak`);
      log(`migrated ${path.basename(file)} v2 → v3`);
      next = engine.migrate(state, books);
    }
    const added = engine.addSymbols(next, SYMBOLS, now);
    if (added.length) {
      fs.copyFileSync(file, `${file}.pre-${added.join('-')}-${now}.bak`);
      log(`${path.basename(file)}: added ${added.join(', ')}`);
      save(file, next);
    }
    return next;
  }
  if (state) fs.renameSync(file, `${file}.v${state.version || 1}-${now}.bak`);
  log(`starting new paper account ${path.basename(file)} with $${CAPITAL}`);
  return engine.createState({ symbols: SYMBOLS, capital: CAPITAL, books, now });
}

// data/bot-control.json = { "id": "<anything unique>", "action": "pause" | "resume" | "flatten", "reason": "..." }
function applyControl(state, now, marks) {
  const c = readJSON(CONTROL_FILE);
  if (!c || c.id === state.controlId) return false;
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
    engine.flattenAll(state, marks, now);
    state.paused = true;
    state.pauseReason = c.reason || '手动全部平仓';
    note('PAUSE', `全部平仓并暂停：${state.pauseReason}`);
  }
  log('control applied', c.action);
  return true;
}

function report(name, state, events, started, errors) {
  const s = engine.summary(state);
  log(
    `${name} equity $${s.equity.toFixed(2)} (${s.returnPct.toFixed(2)}%) · open ${s.open} · gross ${s.gross.toFixed(2)}x · ${((Date.now() - started) / 1000).toFixed(1)}s${errors.length ? ` · errors ${errors.length}` : ''}`,
  );
  for (const e of events.filter(e => e.type !== 'FILTER')) log(name, e.type, e.symbol || '', e.msg);
}

/* ---------- cycles ---------- */
const accounts = { main: null, scalp: null };
async function mainCycle(marks) {
  const started = Date.now(),
    state = accounts.main;
  applyControl(state, started, marks);
  const { market, errors } = await loadAll(loadMain, state, started, marks, MAIN_STALE),
    now = Date.now(),
    events = engine.step(state, market, now);
  if (errors.length) state.events.unshift({ t: now, symbol: null, type: 'ERROR', msg: `数据获取失败：${errors.join('；')}` });
  state.lastRun = { at: now, took: now - started, errors };
  save(MAIN_FILE, state);
  report('main', state, events, started, errors);
  // then refresh the slow factor decisions for the next bars; the scalp account reads them from here
  const t0 = Date.now();
  let refreshed = 0;
  for (const symbol of SYMBOLS) {
    try {
      if (await refreshFactorDecision(state, symbol, Date.now())) refreshed++;
    } catch (error) {
      log('factor decision failed', symbol, error.message);
    }
  }
  if (refreshed) {
    save(MAIN_FILE, state);
    log(`factor decisions refreshed for ${refreshed} symbols in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}
async function scalpCycle(marks) {
  const started = Date.now(),
    state = accounts.scalp;
  for (const symbol of SYMBOLS) state.symbols[symbol].veto = accounts.main.symbols[symbol].veto;
  const { market, errors } = await loadAll(loadScalp, state, started, marks, SCALP_STALE),
    now = Date.now(),
    events = engine.step(state, market, now);
  if (errors.length) state.events.unshift({ t: now, symbol: null, type: 'ERROR', msg: `数据获取失败：${errors.join('；')}` });
  state.lastRun = { at: now, took: now - started, errors };
  save(SCALP_FILE, state);
  if (events.length || errors.length) report('scalp', state, events, started, errors);
}
// Every minute: live stops for the scalp account; on 5-minute and hourly boundaries, the bar decisions.
let mainBusy = false,
  tickBusy = false;
async function tick(minute) {
  if (tickBusy) return log('previous minute still running, skipped');
  tickBusy = true;
  try {
    const marks = await markPrices(),
      now = Date.now();
    const controlled = applyControl(accounts.scalp, now, marks),
      stops = engine.checkStops(accounts.scalp, marks, now);
    if (stops.length) report('scalp', accounts.scalp, stops, now, []);
    if (minute % 5 === 0) await scalpCycle(marks);
    else if (stops.length || controlled) save(SCALP_FILE, accounts.scalp);
    if (minute % 60 === 0 && !mainBusy) {
      mainBusy = true;
      // not awaited: the factor refresh after the main cycle takes ~90 s and must not hold up the minute ticks
      mainCycle(marks)
        .catch(error => log('main cycle failed', error.stack || error.message))
        .finally(() => (mainBusy = false));
    }
  } catch (error) {
    log('tick failed', error.message);
  } finally {
    tickBusy = false;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2)),
    now = Date.now();
  if (args.has('--reset')) {
    for (const file of [MAIN_FILE, SCALP_FILE]) if (fs.existsSync(file)) fs.renameSync(file, `${file}.reset-${now}.bak`);
    log('both accounts archived; new accounts start on the next cycle');
    if (!args.has('--once')) return;
  }
  accounts.main = loadOrCreate(MAIN_FILE, MAIN_BOOKS, now);
  accounts.scalp = loadOrCreate(SCALP_FILE, SCALP_BOOKS, now);
  const marks = await markPrices();
  if (args.has('--once')) {
    await mainCycle(marks);
    return scalpCycle(marks);
  }
  log(`0xKia Bot paper trading · ${SYMBOLS.length} symbols · main ${MAIN_FILE} · scalp ${SCALP_FILE}`);
  mainBusy = true;
  mainCycle(marks)
    .catch(error => log('main cycle failed', error.stack || error.message))
    .finally(() => (mainBusy = false));
  await scalpCycle(marks).catch(error => log('scalp cycle failed', error.stack || error.message));
  for (;;) {
    await sleep(MIN - (Date.now() % MIN) + TICK_DELAY);
    await tick(Math.floor(Date.now() / MIN) % 60);
  }
}

if (require.main === module)
  main().catch(error => {
    log(error.stack || error.message);
    process.exit(1);
  });
