// Entropy × Arcus paper arbitrage service (systemd unit bluetraders-arb). Paper only: no keys, no orders, no transfers.
//
// Every minute: Entropy (Hyperliquid HIP-3 dex "io") order books + funding, Arcus spot router indicative quotes for the
// same stocks, then one engine step. Every hour: the list of stocks both venues carry, and the hourly funding history.
//
//   node arb/run.js           run forever
//   node arb/run.js --once    one step, then exit
//   node arb/run.js --reset   archive the account (nothing deleted); a new one starts on the next run
// State: ARB_DATA_DIR/arb-state.json, read by the dashboard through GET /api/arb.
// Controls: ARB_DATA_DIR/arb-control.json = { "id": "<unique>", "action": "pause" | "resume" | "flatten", "reason": "..." }

const fs = require('fs');
const path = require('path');
const engine = require('./engine');

const DATA_DIR = process.env.ARB_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'arb-state.json');
const FUNDING_FILE = path.join(DATA_DIR, 'arb-funding.json'); // hourly funding history cache (not served)
const CONTROL_FILE = path.join(DATA_DIR, 'arb-control.json');
const HL = 'https://api.hyperliquid.xyz/info';
const DEX = 'io';
const ARCUS = 'https://router.spot.arcus.xyz/v1';
const MIN = 60000;
const HOUR = 36e5;
const FUNDING_DAYS = 30;
const TICK_DELAY = 10000;

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function request(url, body, tries = 3) {
  for (let k = 1; ; k++) {
    try {
      const res = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Bluetraders-Arb/1.0' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      if (res.status === 429) throw new Error('rate limited');
      if (!res.ok) {
        const error = new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
        error.final = res.status >= 400 && res.status < 500;
        throw error;
      }
      return JSON.parse(text);
    } catch (error) {
      if (error.final || k >= tries) throw error;
      await sleep(800 * k);
    }
  }
}
const hl = body => request(HL, body);
async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

/* ---------- universe: stocks both venues list ---------- */
let universe = { at: 0, symbols: [], tokens: {}, usdg: null };
async function refreshUniverse(now) {
  if (now - universe.at < HOUR && universe.symbols.length) return;
  const [meta, tokens] = await Promise.all([hl({ type: 'meta', dex: DEX }), request(`${ARCUS}/tokens`)]);
  const byName = Object.fromEntries(tokens.filter(t => t.chainId === 4663 && !t.restricted).map(t => [t.symbol, t]));
  const usdg = byName.USDG;
  if (!usdg) throw new Error('Arcus token list has no USDG');
  const symbols = meta.universe
    .filter(u => !u.isDelisted)
    .map(u => u.name.split(':')[1])
    .filter(s => byName[s] && byName[s].category !== 'stablecoin');
  universe = { at: now, symbols, tokens: byName, usdg };
  log(`universe: ${symbols.length} stocks on both venues: ${symbols.join(' ')}`);
}

/* ---------- funding history (hourly), kept on disk so restarts do not refetch 30 days ---------- */
let fundingCache = readJSON(FUNDING_FILE) || {};
let fundingAt = 0;
async function refreshFunding(now) {
  if (now - fundingAt < 20 * MIN) return; // settlements are hourly; refresh a few times an hour
  const from = now - FUNDING_DAYS * 24 * HOUR;
  await pool(universe.symbols, 3, async symbol => {
    let rows = (fundingCache[symbol] || []).filter(f => f.t > from),
      start = rows.length ? rows.at(-1).t + 1 : from;
    try {
      for (let page = 0; page < 4; page++) {
        const batch = await hl({ type: 'fundingHistory', coin: `${DEX}:${symbol}`, startTime: start });
        if (!batch.length) break;
        rows = rows.concat(batch.map(f => ({ t: f.time, rate: +f.fundingRate })));
        if (batch.length < 500) break;
        start = batch.at(-1).time + 1;
      }
      fundingCache[symbol] = rows;
    } catch (error) {
      log('funding history failed', symbol, error.message);
    }
  });
  fundingAt = now;
  save(FUNDING_FILE, fundingCache);
}

/* ---------- one snapshot ---------- */
// Arcus indicative price for selling `amount` (human units) of one token for another; the result is all-in (fees taken in the trade token).
async function arcusOut(sell, buy, amount) {
  const raw = BigInt(Math.floor(amount * 1e6)) * 10n ** BigInt(sell.decimals - 6);
  const q = await request(`${ARCUS}/price?sellToken=${sell.address}&buyToken=${buy.address}&sellAmount=${raw}`);
  const best = (q.all || []).find(a => a.venue === q.recommended) || (q.all || [])[0];
  if (!best?.buyAmount) throw new Error(q.errors?.[0]?.message || q.code || 'no Arcus quote');
  const out = Number(BigInt(best.buyAmount) / 10n ** BigInt(Math.max(0, buy.decimals - 9))) / 10 ** Math.min(9, buy.decimals);
  const feeBps = (best.fees || []).reduce((s, f) => s + (f.bps || 0), 0);
  return { out, feeBps, ref: q.referencePrice ? Number(q.referencePrice) : null };
}
async function snapshot(now, notional) {
  const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs', dex: DEX }),
    ctx = Object.fromEntries(meta.universe.map((u, i) => [u.name.split(':')[1], ctxs[i]])),
    out = {};
  await pool(universe.symbols, 4, async symbol => {
    const c = ctx[symbol],
      token = universe.tokens[symbol];
    const m = { funding: fundingCache[symbol] || [] };
    try {
      const book = await hl({ type: 'l2Book', coin: `${DEX}:${symbol}` }),
        bid = book.levels[0]?.[0] ? +book.levels[0][0].px : null,
        ask = book.levels[1]?.[0] ? +book.levels[1][0].px : null;
      m.entropy = { bid, ask, mid: bid && ask ? (bid + ask) / 2 : null, oracle: +c?.oraclePx || null, mark: +c?.markPx || null, funding: c ? +c.funding : null };
      if (bid && ask) {
        const usdg = universe.usdg,
          buy = await arcusOut(usdg, token, notional),
          sellQty = notional / m.entropy.mid,
          sell = await arcusOut(token, usdg, sellQty);
        m.arcus = { buy: notional / buy.out, sell: sell.out / sellQty, ref: buy.ref ? 1 / buy.ref : null, feeBps: buy.feeBps };
      }
    } catch (error) {
      m.error = `数据获取失败：${error.message.slice(0, 100)}`;
    }
    out[symbol] = m;
  });
  return out;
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
function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
  fs.renameSync(`${file}.tmp`, file);
}
function applyControl(state, now) {
  const c = readJSON(CONTROL_FILE);
  if (!c || c.id === state.controlId) return [];
  state.controlId = c.id;
  const note = (type, msg) => state.events.unshift({ t: now, symbol: null, type, msg });
  let events = [];
  if (c.action === 'pause') {
    state.paused = true;
    state.pauseReason = c.reason || '手动暂停';
    note('PAUSE', `手动暂停开新仓：${state.pauseReason}`);
  } else if (c.action === 'resume') {
    state.paused = false;
    state.pauseReason = null;
    note('RESUME', '恢复开新仓');
  } else if (c.action === 'flatten') {
    events = engine.flattenAll(state, now);
    state.paused = true;
    state.pauseReason = c.reason || '手动全部平仓';
    note('PAUSE', `全部平仓并暂停：${state.pauseReason}`);
  }
  log('control applied', c.action);
  return events;
}

let state = null;
async function run() {
  const started = Date.now();
  await refreshUniverse(started);
  await refreshFunding(started);
  const snap = await snapshot(started, state.rules.pairNotional),
    now = Date.now();
  applyControl(state, now);
  const events = engine.step(state, snap, now),
    errors = Object.entries(snap)
      .filter(([, m]) => m.error)
      .map(([s, m]) => `${s}: ${m.error}`);
  state.universe = universe.symbols;
  state.lastRun = { at: now, took: now - started, errors };
  save(STATE_FILE, state);
  const s = engine.summary(state);
  log(`equity $${s.equity.toFixed(2)} (${s.returnPct.toFixed(3)}%) · pairs ${s.open} · ${((now - started) / 1000).toFixed(1)}s${errors.length ? ` · errors ${errors.length}` : ''}`);
  for (const e of events) log(e.type, e.symbol || '', e.msg);
}

async function main() {
  const args = new Set(process.argv.slice(2)),
    now = Date.now();
  if (args.has('--reset') && fs.existsSync(STATE_FILE)) {
    fs.renameSync(STATE_FILE, `${STATE_FILE}.reset-${now}.bak`);
    log('account archived');
    if (!args.has('--once')) return;
  }
  state = readJSON(STATE_FILE) || engine.createState({ now });
  if (args.has('--once')) return run();
  log(`Entropy × Arcus paper arbitrage · ${STATE_FILE}`);
  for (;;) {
    await run().catch(error => log('run failed', error.stack || error.message));
    await sleep(MIN - (Date.now() % MIN) + TICK_DELAY);
  }
}

if (require.main === module)
  main().catch(error => {
    log(error.stack || error.message);
    process.exit(1);
  });
