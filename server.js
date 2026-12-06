const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { relayRest, relayStream, binanceHealth } = require('./binance-relay');

const USER_AGENT = 'Bluetraders/1.1';

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const root = path.join(__dirname, 'public');
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

// Applied to every response. Scripts, fonts and data all come from this origin; inline style attributes
// are still needed because the dashboard renders bars and heat cells with style="width/background".
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

function json(response, status, body) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

// Cache a slow third-party lookup for `ttl` ms and merge concurrent callers into one upstream request,
// so a burst of visitors costs iShares / Polymarket / Kalshi a single request. Failures are not cached.
const memo = new Map();
function cached(key, ttl, load) {
  const entry = memo.get(key);
  if (entry?.value && Date.now() - entry.at < ttl) return Promise.resolve(entry.value);
  if (entry?.pending) return entry.pending;
  const pending = load().then(
    value => {
      memo.set(key, { value, at: Date.now() });
      return value;
    },
    error => {
      if (entry?.value) memo.set(key, entry);
      else memo.delete(key);
      throw error;
    },
  );
  memo.set(key, { ...entry, pending });
  return pending;
}

async function proxyPolymarket(request, response) {
  // Only the dashboard's own query is supported; it is cached for 15 s.
  try {
    const body = await cached('polymarket-trades', 15000, () =>
      // Data API v1 was retired (HTTP 410); v2 wraps the same trade objects in { data, pagination }.
      requestText('data-api.polymarket.com', '/v2/trades?limit=500&takerOnly=true').then(text => {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : parsed.data || [];
      }),
    );
    json(response, 200, body);
  } catch (error) {
    json(response, 502, { error: 'Polymarket unavailable', detail: error.message });
  }
}

function requestText(hostname, requestPath, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const upstream = https.request(
      {
        hostname,
        path: requestPath,
        method: 'GET',
        // Polymarket Gamma serves large pages gzip-only (HTTP 406 otherwise).
        headers: {
          Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
          'Accept-Encoding': 'gzip',
          'User-Agent': `Mozilla/5.0 ${USER_AGENT}`,
        },
        timeout,
      },
      result => {
        let body = '';
        const stream = /gzip/i.test(result.headers['content-encoding'] || '')
          ? result.pipe(zlib.createGunzip())
          : result;
        stream.setEncoding('utf8');
        stream.on('error', reject);
        stream.on('data', chunk => {
          body += chunk;
          if (body.length > 16 * 1024 * 1024) upstream.destroy(new Error('response too large'));
        });
        stream.on('end', () =>
          result.statusCode >= 200 && result.statusCode < 300
            ? resolve(body)
            : reject(new Error(`HTTP ${result.statusCode}`)),
        );
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', reject);
    upstream.end();
  });
}

async function loadIbit() {
  const html = await requestText('www.ishares.com', '/us/products/333011/ishares-bitcoin-trust-etf');
  const navMatch = html.match(/&quot;navAmount&quot;[\s\S]{0,1200}?&quot;value&quot;:([0-9.]+)/);
  const closeMatch = html.match(
    /&quot;closingPrice&quot;[\s\S]{0,700}?&quot;formattedValue&quot;:&quot;([0-9.]+)&quot;[\s\S]{0,500}?&quot;formattedAsOfDate&quot;:&quot;([^&]+)&quot;/,
  );
  const premiumMatch = html.match(
    /&quot;premiumDiscountClosingPriceNavPercent&quot;[\s\S]{0,700}?&quot;formattedValue&quot;:&quot;(-?[0-9.]+)&quot;/,
  );
  if (!navMatch || !closeMatch) throw new Error('Official IBIT fields not found');
  return {
    symbol: 'IBIT',
    nav: Number(navMatch[1]),
    closingPrice: Number(closeMatch[1]),
    asOf: closeMatch[2],
    premiumPercent: premiumMatch ? Number(premiumMatch[1]) : null,
    source: 'BlackRock iShares',
  };
}

// IBIT NAV is published once a day; 10 minutes is plenty fresh.
async function serveIbit(response) {
  try {
    json(response, 200, await cached('ibit', 600000, loadIbit));
  } catch (error) {
    json(response, 502, { error: 'IBIT official data unavailable', detail: error.message });
  }
}

function parseArray(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '[]');
  } catch {
    return [];
  }
}

async function loadPredictionPairs() {
  const [polyRaw, kalshiRaw] = await Promise.all([
    requestText('gamma-api.polymarket.com', '/events?active=true&closed=false&limit=200&order=endDate&ascending=true'),
    requestText('api.elections.kalshi.com', '/trade-api/v2/markets?limit=1000&status=open'),
  ]);
  const events = JSON.parse(polyRaw),
    kalshiMarkets = JSON.parse(kalshiRaw).markets || [],
    polyCandidates = [];
  for (const event of events)
    for (const market of event.markets || []) {
      const title = market.question || event.title || '';
      if (
        !/bitcoin|btc|ethereum|eth|crypto|solana|xrp/i.test(title) ||
        !/up|down|higher|lower|above|below/i.test(title)
      )
        continue;
      const tokenIds = parseArray(market.clobTokenIds),
        outcomes = parseArray(market.outcomes);
      if (tokenIds.length !== 2) continue;
      polyCandidates.push({ title, tokenIds, outcomes, endDate: market.endDate || event.endDate });
      if (polyCandidates.length >= 30) break;
    }
  const normalizedKalshi = kalshiMarkets.filter(market =>
    /bitcoin|btc|ethereum|eth|crypto|solana|xrp/i.test(`${market.title} ${market.subtitle || ''}`),
  );
  const matches = [];
  for (const poly of polyCandidates) {
    let best = null;
    for (const kalshi of normalizedKalshi) {
      const score = marketSimilarity(poly.title, `${kalshi.title} ${kalshi.subtitle || ''}`);
      const dateGap =
        poly.endDate && kalshi.close_time
          ? Math.abs(new Date(poly.endDate) - new Date(kalshi.close_time)) / 86400000
          : 0;
      if (score >= 0.42 && dateGap <= 2 && (!best || score > best.score)) best = { kalshi, score, dateGap };
    }
    if (best) matches.push({ poly, ...best });
  }
  const priced = await Promise.all(
    matches.slice(0, 8).map(async match => {
      const books = await Promise.all(
        match.poly.tokenIds.map(id =>
          requestText('clob.polymarket.com', `/book?token_id=${encodeURIComponent(id)}`).then(JSON.parse),
        ),
      );
      const quotes = books.map(book => ({
        bid: Math.max(...(book.bids || []).map(order => Number(order.price)).filter(Number.isFinite)),
        ask: Math.min(...(book.asks || []).map(order => Number(order.price)).filter(Number.isFinite)),
      }));
      let yesIndex = match.poly.outcomes.findIndex(outcome =>
        /^(yes|up|higher|above)$/.test(String(outcome).toLowerCase()),
      );
      if (yesIndex < 0) yesIndex = 0;
      const noIndex = yesIndex === 0 ? 1 : 0;
      if (yesIndex < 0 || !quotes.every(quote => Number.isFinite(quote.bid) && Number.isFinite(quote.ask))) return null;
      const kalshi = match.kalshi,
        kalshiQuote = {
          yesBid: kalshiPrice(kalshi, 'yes_bid'),
          yesAsk: kalshiPrice(kalshi, 'yes_ask'),
          noBid: kalshiPrice(kalshi, 'no_bid'),
          noAsk: kalshiPrice(kalshi, 'no_ask'),
        };
      if (!Object.values(kalshiQuote).every(Number.isFinite)) return null;
      return {
        id: kalshi.ticker,
        title: match.poly.title,
        kalshiTitle: `${kalshi.title} ${kalshi.subtitle || ''}`.trim(),
        endDate: match.poly.endDate,
        confidence: match.score,
        poly: {
          yesBid: quotes[yesIndex].bid,
          yesAsk: quotes[yesIndex].ask,
          noBid: quotes[noIndex].bid,
          noAsk: quotes[noIndex].ask,
        },
        kalshi: kalshiQuote,
      };
    }),
  );
  const markets = priced.filter(Boolean);
  return { markets, source: 'Polymarket CLOB + Kalshi public API', asOf: new Date().toISOString() };
}

/* ---------- BTC cycle valuation: daily price + MVRV (CoinMetrics community) and CVDD (bitcoin-data.com) ---------- */
// Both sources update once a day. bitcoin-data.com allows ~15 requests/day on the free tier, so the merged
// series is cached for 6 hours and the last good copy keeps being served if a refresh fails.
const DAY_MS = 86400000;
const dayNumber = isoDate => Math.round(Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`) / DAY_MS);

async function loadCycleData() {
  const [metricsText, cvddText] = await Promise.all([
    requestText(
      'community-api.coinmetrics.io',
      '/v4/timeseries/asset-metrics?assets=btc&metrics=PriceUSD,CapMVRVCur&frequency=1d&start_time=2010-01-01&page_size=10000',
      30000,
    ),
    requestText('bitcoin-data.com', '/v1/cvdd/csv', 30000).catch(error => {
      console.warn('CVDD unavailable:', error.message);
      return null;
    }),
  ]);
  const rows = (JSON.parse(metricsText).data || [])
    .map(r => ({ day: dayNumber(r.time), price: Number(r.PriceUSD), mvrv: Number(r.CapMVRVCur) }))
    .filter(r => Number.isFinite(r.price) && r.price > 0 && Number.isFinite(r.mvrv) && r.mvrv > 0)
    .sort((a, b) => a.day - b.day);
  if (rows.length < 1000) throw new Error('CoinMetrics returned too little history');
  // CVDD has occasional missing days; carry the last value forward (never backward, so no look-ahead).
  const cvddByDay = new Map();
  if (cvddText)
    for (const line of cvddText.trim().split('\n').slice(1)) {
      const [d, , value] = line.split(',');
      const v = Number(value);
      if (d && Number.isFinite(v) && v > 0) cvddByDay.set(dayNumber(d), v);
    }
  let lastCvdd = null;
  const round = (v, digits) => (v === null ? null : Number(v.toPrecision(digits)));
  const start = rows[0].day;
  const out = { start, price: [], mvrv: [], cvdd: [] };
  let expected = start;
  for (const r of rows) {
    // Keep the arrays index-aligned with consecutive days; fill any gap with the previous row.
    while (expected < r.day && out.price.length) {
      out.price.push(out.price.at(-1));
      out.mvrv.push(out.mvrv.at(-1));
      out.cvdd.push(out.cvdd.at(-1));
      expected++;
    }
    if (cvddByDay.has(r.day)) lastCvdd = cvddByDay.get(r.day);
    out.price.push(round(r.price, 7));
    out.mvrv.push(round(r.mvrv, 5));
    out.cvdd.push(round(lastCvdd, 6));
    expected = r.day + 1;
  }
  return {
    ...out,
    cvddAvailable: cvddByDay.size > 0,
    source: 'CoinMetrics Community (PriceUSD, CapMVRVCur) · bitcoin-data.com (CVDD)',
    asOf: new Date().toISOString(),
  };
}

let cycleStale = null;
async function serveCycle(response) {
  try {
    cycleStale = await cached('btc-cycle', 6 * 3600000, loadCycleData);
    json(response, 200, cycleStale);
  } catch (error) {
    if (cycleStale) return json(response, 200, { ...cycleStale, stale: true });
    json(response, 502, { error: 'Cycle data unavailable', detail: error.message });
  }
}

// One refresh pulls ~1000 Kalshi markets plus up to 16 Polymarket order books, so share it for 45 s.
async function servePredictionPairs(response) {
  try {
    json(response, 200, await cached('prediction-pairs', 45000, loadPredictionPairs));
  } catch (error) {
    json(response, 502, { error: 'Cross-venue data unavailable', detail: error.message });
  }
}

function normalizedNumbers(text) {
  return [
    ...String(text)
      .toLowerCase()
      .matchAll(/\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k)?/g),
  ]
    .map(match => Math.round(Number(match[1].replace(/,/g, '')) * (match[2] ? 1000 : 1)))
    .filter(number => number > 10);
}

function marketSimilarity(left, right) {
  const leftNumbers = normalizedNumbers(left),
    rightNumbers = normalizedNumbers(right);
  if (leftNumbers.length && rightNumbers.length && !leftNumbers.some(number => rightNumbers.includes(number))) return 0;
  const words = text =>
    new Set(
      String(text)
        .toLowerCase()
        .replace(/[^a-z0-9 ]/g, ' ')
        .split(/\s+/)
        .filter(word => word.length > 2 && !['will', 'the', 'before', 'after', 'price'].includes(word)),
    );
  const a = words(left),
    b = words(right),
    intersection = [...a].filter(word => b.has(word)).length,
    union = new Set([...a, ...b]).size;
  return union ? intersection / union : 0;
}

function kalshiPrice(market, field) {
  const dollars = market[`${field}_dollars`];
  if (dollars !== undefined && dollars !== null && dollars !== '') return Number(dollars);
  const cents = market[field];
  return cents === undefined || cents === null ? NaN : Number(cents) / 100;
}

// Static files are small and few, so keep each one (and its gzip copy) in memory, keyed by mtime.
const staticCache = new Map();
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg']);

function serveStatic(request, response) {
  let requestPath;
  try {
    requestPath = decodeURIComponent(new URL(request.url, 'http://local').pathname);
  } catch {
    return response.writeHead(400).end('Bad request');
  }
  const relative = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
  const filePath = path.resolve(root, relative);
  if (!filePath.startsWith(root + path.sep)) return response.writeHead(403).end('Forbidden');
  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile())
      return response.writeHead(statError && statError.code !== 'ENOENT' ? 500 : 404).end('Not found');
    const ext = path.extname(filePath);
    const headers = {
      'Content-Type': mime[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      Vary: 'Accept-Encoding',
    };
    const wantsGzip = COMPRESSIBLE.has(ext) && /\bgzip\b/.test(request.headers['accept-encoding'] || '');
    const hit = staticCache.get(filePath);
    const respond = entry => {
      if (wantsGzip) headers['Content-Encoding'] = 'gzip';
      response.writeHead(200, headers);
      response.end(wantsGzip ? entry.gz : entry.data);
    };
    if (hit && hit.mtime === stat.mtimeMs) return respond(hit);
    fs.readFile(filePath, (error, data) => {
      if (error) return response.writeHead(500).end('Read error');
      const done = gz => {
        const entry = { mtime: stat.mtimeMs, data, gz };
        staticCache.set(filePath, entry);
        respond(entry);
      };
      if (!COMPRESSIBLE.has(ext)) return done(null);
      zlib.gzip(data, { level: 9 }, (gzError, gz) =>
        gzError ? response.writeHead(500).end('Compress error') : done(gz),
      );
    });
  });
}

// Cheap liveness check for the platform (no upstream traffic). Binance reachability lives at /api/health/binance.
let binanceHealthCache = null;
async function serveBinanceHealth(response) {
  if (!binanceHealthCache || Date.now() - binanceHealthCache.at > 15000)
    binanceHealthCache = { at: Date.now(), value: await binanceHealth() };
  json(response, 200, { status: 'ok', binance: binanceHealthCache.value });
}

const server = http.createServer((request, response) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
  const pathname = request.url.split('?')[0];
  if (pathname === '/api/polymarket/trades') return proxyPolymarket(request, response);
  if (pathname === '/api/strategy/ibit') return serveIbit(response);
  if (pathname === '/api/strategy/polymarket-pairs') return servePredictionPairs(response);
  if (pathname === '/api/cycle') return serveCycle(response);
  if (request.url.startsWith('/bapi/')) return relayRest(request, response);
  if (request.url.startsWith('/bstream/')) return relayStream(request, response);
  if (pathname === '/api/health') return json(response, 200, { status: 'ok', uptime: Math.round(process.uptime()) });
  if (pathname === '/api/health/binance') return serveBinanceHealth(response);
  if (request.method !== 'GET' && request.method !== 'HEAD') return response.writeHead(405).end('Method not allowed');
  serveStatic(request, response);
});
if (require.main === module) server.listen(port, host, () => console.log(`Bluetraders: http://${host}:${port}`));

// Render's free plan sleeps after 15 minutes without inbound traffic, and waking takes 30-50 s.
// When deployed there, ping our own public URL every 10 minutes so first visitors don't wait.
if (require.main === module && process.env.RENDER_EXTERNAL_URL && process.env.KEEP_AWAKE !== '0') {
  setInterval(
    () => {
      fetch(`${process.env.RENDER_EXTERNAL_URL}/api/health`, { signal: AbortSignal.timeout(10000) }).catch(() => {});
    },
    10 * 60 * 1000,
  ).unref();
}

module.exports = { server, normalizedNumbers, marketSimilarity, kalshiPrice, cached, loadCycleData };
