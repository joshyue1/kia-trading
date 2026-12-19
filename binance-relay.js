// Binance relay: visitors never talk to Binance directly (blocked in mainland China, 451 in the US).
//   REST    GET /bapi/{spot|fapi|fdata}/<endpoint>?...   -> api.binance.com/api/v3, fapi.binance.com/fapi/v1, fapi.binance.com/futures/data
//   Streams GET /bstream/kline?symbol=&interval=          -> SSE, one shared upstream kline socket per stream
//           GET /bstream/trades?symbol=                   -> SSE, futures aggTrade aggregated into 250 ms buckets (spot fallback)
// Responses are cached briefly and identical in-flight requests are merged, so many visitors cost
// Binance about the same request weight as one. Query parameters are whitelisted per endpoint so a
// visitor cannot bypass the cache with random values, and each IP gets a per-minute request budget.

const zlib = require('zlib');
const { promisify } = require('util');
const gzip = promisify(zlib.gzip);

const USER_AGENT = 'Bluetraders/1.1';
// MSTR and CRCL are equity perpetuals: Binance lists them on USD-M futures only, with no spot market.
const FUTURES_ONLY = new Set(['MSTRUSDT', 'CRCLUSDT']);
const SYMBOLS = new Set([
  ...['BTC', 'ETH', 'SUI', 'SOL', 'ZEC', 'NEAR', 'XRP', 'BNB', 'HYPE', 'TRX', 'WLD', 'ENA', 'AAVE', 'DOGE', 'UNI', 'LINK', 'SEI', 'NIL'].map(
    asset => `${asset}USDT`,
  ),
  ...FUTURES_ONLY,
]);
const INTERVALS = new Set([
  '1s',
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
  '1M',
]);
// On-chain tokens with no Binance market (watchlist "DEX" tiles). Only these contract addresses are relayed.
const DEX_TOKENS = new Set([
  'GWTP6M5bxhaJ1k2Kxvf8hhYaHE6jZMhh4cKzFuCpnc83', // USEFUL (Solana)
]);
const PERIODS = new Set(['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);
// Every `limit` the dashboard actually asks for. Anything else is rejected so the cache key space stays small.
const LIMITS = new Set([1, 2, 5, 10, 20, 24, 50, 100, 120, 200, 210, 260, 365, 500, 630, 1000]);

// Per endpoint: cache TTL (ms) and the query parameters it accepts.
const SYM = ['symbol'];
const SERIES = ['symbol', 'period', 'limit'];
const UPSTREAM = {
  spot: {
    base: 'https://api.binance.com/api/v3',
    endpoints: {
      klines: { ttl: 2000, params: ['symbol', 'interval', 'limit', 'endTime'] },
      'ticker/24hr': { ttl: 4000, params: SYM },
      depth: { ttl: 1500, params: ['symbol', 'limit'] },
      'ticker/price': { ttl: 2000, params: SYM },
      ping: { ttl: 5000, params: [] },
    },
  },
  fapi: {
    base: 'https://fapi.binance.com/fapi/v1',
    endpoints: {
      openInterest: { ttl: 5000, params: SYM },
      premiumIndex: { ttl: 4000, params: SYM },
      'ticker/24hr': { ttl: 5000, params: SYM },
      fundingRate: { ttl: 300000, params: ['symbol', 'limit'] },
      fundingInfo: { ttl: 3600000, params: [] },
      depth: { ttl: 1500, params: ['symbol', 'limit'] },
      'ticker/price': { ttl: 2000, params: SYM },
      klines: { ttl: 3000, params: ['symbol', 'interval', 'limit', 'endTime'] },
      aggTrades: { ttl: 1000, params: ['symbol', 'limit'] },
      ping: { ttl: 5000, params: [] },
    },
  },
  fdata: {
    base: 'https://fapi.binance.com/futures/data',
    endpoints: {
      openInterestHist: { ttl: 60000, params: SERIES },
      globalLongShortAccountRatio: { ttl: 60000, params: SERIES },
      topLongShortPositionRatio: { ttl: 60000, params: SERIES },
      takerlongshortRatio: { ttl: 60000, params: SERIES },
      basis: { ttl: 60000, params: ['pair', 'contractType', 'period', 'limit'] },
    },
  },
  // DexScreener: /bapi/dex/tokens?address=<CA>  ->  api.dexscreener.com/latest/dex/tokens/<CA>
  dex: {
    base: 'https://api.dexscreener.com/latest/dex',
    endpoints: {
      tokens: { ttl: 30000, params: ['address'] },
    },
  },
};

/* ---------- validation ---------- */
const reject = (status, error) => ({ status, body: JSON.stringify({ error }), ttl: 0 });

// Returns an error result, or null when every parameter is allowed. Also canonicalises the query order.
function validate(searchParams, allowed) {
  for (const key of searchParams.keys())
    if (!allowed.includes(key)) return reject(400, `Parameter not allowed: ${key}`);
  for (const key of new Set(searchParams.keys()))
    if (searchParams.getAll(key).length > 1) return reject(400, `Duplicate parameter: ${key}`);
  const p = Object.fromEntries(searchParams);
  if ('symbol' in p && !SYMBOLS.has(p.symbol)) return reject(400, 'Symbol not allowed');
  if ('pair' in p && !SYMBOLS.has(p.pair)) return reject(400, 'Symbol not allowed');
  if ('address' in p && !DEX_TOKENS.has(p.address)) return reject(400, 'Token not allowed');
  if ('interval' in p && !INTERVALS.has(p.interval)) return reject(400, 'Interval not allowed');
  if ('period' in p && !PERIODS.has(p.period)) return reject(400, 'Period not allowed');
  if ('contractType' in p && p.contractType !== 'PERPETUAL') return reject(400, 'contractType not allowed');
  if ('limit' in p && !LIMITS.has(Number(p.limit))) return reject(400, 'limit not allowed');
  if ('endTime' in p) {
    // Pagination always asks for "one ms before a bar opened", so a valid endTime is (minute boundary - 1).
    const endTime = Number(p.endTime),
      step = p.interval === '1s' ? 1000 : 60000;
    if (!Number.isInteger(endTime) || (endTime + 1) % step !== 0 || endTime > Date.now())
      return reject(400, 'endTime not allowed');
  }
  return null;
}

/* ---------- per-IP request budget ---------- */
const RATE_WINDOW = 60000;
const RATE_LIMIT = Number(process.env.RELAY_RATE_LIMIT || 600); // relayed paths per IP per minute (a batch counts each path)
const buckets = new Map();

// Proxy headers are client-controlled unless a trusted proxy sits in front of us, so they are only honoured
// when TRUST_PROXY is set (Render, Cloudflare tunnel). On a bare server the socket address is the truth.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
function clientIp(request) {
  if (TRUST_PROXY) {
    const cf = request.headers['cf-connecting-ip'];
    if (cf) return cf;
    // The proxy appends the real client address last; earlier entries are client-supplied.
    const forwarded = String(request.headers['x-forwarded-for'] || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (forwarded.length) return forwarded.at(-1);
  }
  return request.socket.remoteAddress || 'unknown';
}

function takeBudget(request, cost = 1) {
  const ip = clientIp(request),
    now = Date.now();
  let bucket = buckets.get(ip);
  if (!bucket || now - bucket.start >= RATE_WINDOW) buckets.set(ip, (bucket = { start: now, used: 0 }));
  bucket.used += cost;
  return bucket.used <= RATE_LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of buckets) if (now - bucket.start >= RATE_WINDOW) buckets.delete(ip);
}, RATE_WINDOW).unref();

/* ---------- cache (bounded by total bytes, oldest evicted first) ---------- */
const CACHE_MAX_BYTES = Number(process.env.RELAY_CACHE_MB || 48) * 1024 * 1024;
const cache = new Map();
const inflight = new Map();
let cacheBytes = 0;

function cacheSet(url, entry) {
  cacheDelete(url);
  entry.size = entry.body.length;
  cache.set(url, entry);
  cacheBytes += entry.size;
  while (cacheBytes > CACHE_MAX_BYTES && cache.size) cacheDelete(cache.keys().next().value);
}
function cacheDelete(url) {
  const old = cache.get(url);
  if (!old) return;
  cacheBytes -= old.size + (old.gz?.length || 0);
  cache.delete(url);
}
// Expired entries are dropped periodically so memory does not stay pinned by data nobody asks for.
setInterval(() => {
  const now = Date.now();
  for (const [url, entry] of cache) if (now - entry.at > entry.ttl) cacheDelete(url);
}, 60000).unref();

const acceptsGzip = request => request && /\bgzip\b/.test(request.headers['accept-encoding'] || '');

async function send(response, status, body, maxAge = 0, request = null, gzipped = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': maxAge ? `public, max-age=${Math.floor(maxAge / 1000)}` : 'no-store',
    Vary: 'Accept-Encoding',
  };
  // Kline JSON compresses ~5-8x; this matters a lot on slow links between visitors and the server.
  // Compression runs on the libuv thread pool so it never stalls the SSE fan-out.
  if (acceptsGzip(request) && (gzipped || body.length > 1024)) {
    try {
      body = gzipped || (await gzip(body, { level: 6 }));
      headers['Content-Encoding'] = 'gzip';
    } catch {}
  }
  if (response.destroyed) return;
  response.writeHead(status, headers);
  response.end(body);
}

async function fetchUpstream(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(12000),
  });
  return { status: res.status, body: await res.text() };
}

// Resolve one relayed path such as "/bapi/spot/klines?symbol=BTCUSDT&interval=1h" -> { status, body, ttl, url }.
async function resolve(pathWithQuery) {
  let incoming;
  try {
    incoming = new URL(pathWithQuery, 'http://local');
  } catch {
    return reject(400, 'Bad path');
  }
  let [, prefix, venue, ...rest] = incoming.pathname.split('/');
  // Spot requests for a futures-only symbol are served from the same endpoint on USD-M futures (same response shape).
  if (venue === 'spot' && FUTURES_ONLY.has(incoming.searchParams.get('symbol'))) venue = 'fapi';
  const endpoint = rest.join('/'),
    upstream = prefix === 'bapi' && Object.hasOwn(UPSTREAM, venue) ? UPSTREAM[venue] : null,
    spec = upstream && Object.hasOwn(upstream.endpoints, endpoint) ? upstream.endpoints[endpoint] : null;
  if (!spec) return reject(404, 'Endpoint not relayed');
  const invalid = validate(incoming.searchParams, spec.params);
  if (invalid) return invalid;
  incoming.searchParams.sort();
  // Historical pages (explicit endTime) never change, so they can be cached for much longer.
  const ttl = incoming.searchParams.has('endTime') ? 600000 : spec.ttl;
  // DexScreener takes the token address in the path, not the query string.
  const url =
    venue === 'dex'
      ? `${upstream.base}/${endpoint}/${incoming.searchParams.get('address')}`
      : `${upstream.base}/${endpoint}${incoming.search}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < hit.ttl) return { status: hit.status, body: hit.body, ttl, url };
  try {
    if (!inflight.has(url))
      inflight.set(
        url,
        fetchUpstream(url).finally(() => inflight.delete(url)),
      );
    const result = await inflight.get(url);
    if (result.status === 200 && !cache.has(url)) cacheSet(url, { ...result, at: Date.now(), ttl });
    return { ...result, ttl: result.status === 200 ? ttl : 0, url };
  } catch (error) {
    return { status: 502, body: JSON.stringify({ error: 'Binance unreachable', detail: error.message }), ttl: 0 };
  }
}

const tooMany = response => send(response, 429, JSON.stringify({ error: 'Too many requests, slow down' }));

async function relayRest(request, response) {
  if (request.url === '/bapi/batch') return relayBatch(request, response);
  if (!takeBudget(request)) return tooMany(response);
  const result = await resolve(request.url);
  // Reuse the compressed copy of cached bodies instead of re-compressing on every hit.
  const entry = result.url && cache.get(result.url);
  let gzipped = null;
  if (entry && entry.body === result.body && acceptsGzip(request) && entry.body.length > 1024) {
    if (!entry.gz) {
      try {
        entry.gz = await gzip(entry.body, { level: 6 });
        if (cache.get(result.url) === entry) cacheBytes += entry.gz.length;
      } catch {}
    }
    gzipped = entry.gz;
  }
  send(response, result.status, result.body, result.ttl, request, gzipped);
}

// POST /bapi/batch  body: ["/bapi/spot/...", ...]  ->  [{ status, body }, ...]
// Lets the browser fetch dozens of endpoints in one round trip, which matters behind slow tunnels
// and HTTP/1.1 proxies where the per-host connection limit would otherwise queue requests.
const MAX_BATCH = 25;
function relayBatch(request, response) {
  if (request.method !== 'POST') return send(response, 405, JSON.stringify({ error: 'POST only' }));
  let raw = '';
  request.setEncoding('utf8');
  request.on('data', chunk => {
    raw += chunk;
    if (raw.length > 16 * 1024) request.destroy();
  });
  request.on('end', async () => {
    let paths;
    try {
      paths = JSON.parse(raw);
    } catch {
      return send(response, 400, JSON.stringify({ error: 'Invalid JSON' }));
    }
    if (
      !Array.isArray(paths) ||
      paths.length > MAX_BATCH ||
      !paths.every(p => typeof p === 'string' && p.startsWith('/bapi/'))
    )
      return send(response, 400, JSON.stringify({ error: `Expected up to ${MAX_BATCH} /bapi/ paths` }));
    if (!takeBudget(request, paths.length)) return tooMany(response);
    const results = await Promise.all(paths.map(resolve));
    // Bodies are already JSON text; splice them in without re-parsing. Error bodies may be HTML, so quote those.
    const jsonBody = r => {
      if (r.status === 200) return r.body;
      try {
        JSON.parse(r.body);
        return r.body;
      } catch {
        return JSON.stringify(String(r.body || '').slice(0, 300));
      }
    };
    send(response, 200, `[${results.map(r => `{"status":${r.status},"body":${jsonBody(r)}}`).join(',')}]`, 0, request);
  });
}

/* ---------- shared upstream sockets fanned out over SSE ---------- */
const streams = new Map();
const MAX_SSE_CLIENTS = Number(process.env.MAX_SSE_CLIENTS || 400);
let sseClients = 0;

function openSse(request, response, key, factory) {
  if (sseClients >= MAX_SSE_CLIENTS) return send(response, 503, JSON.stringify({ error: 'Too many live connections' }));
  sseClients++;
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.write('retry: 3000\n\n');
  let stream = streams.get(key);
  if (!stream) {
    stream = factory();
    streams.set(key, stream);
  }
  clearTimeout(stream.idleTimer);
  stream.clients.add(response);
  if (stream.last) response.write(`data: ${stream.last}\n\n`);
  const heartbeat = setInterval(() => response.write(': ping\n\n'), 20000);
  request.on('close', () => {
    sseClients--;
    clearInterval(heartbeat);
    stream.clients.delete(response);
    if (!stream.clients.size)
      stream.idleTimer = setTimeout(() => {
        if (!stream.clients.size) {
          stream.stop();
          streams.delete(key);
        }
      }, 30000);
  });
}

function broadcast(stream, payload) {
  stream.last = payload;
  for (const client of stream.clients) client.write(`data: ${payload}\n\n`);
}

function klineStream(symbol, interval) {
  const stream = { clients: new Set(), last: null, stopped: false, socket: null, pending: null, timer: null };
  const connect = () => {
    if (stream.stopped) return;
    // USD-M klines only arrive on the combined-stream path ({stream, data} envelope, unwrapped below);
    // /market/ws/<symbol>@kline accepts the socket but stays silent.
    const futures = FUTURES_ONLY.has(symbol),
      socket = new WebSocket(
        futures
          ? `wss://fstream.binance.com/market/stream?streams=${symbol.toLowerCase()}@kline_${interval}`
          : `wss://stream.binance.com:9443/ws/${symbol.toLowerCase()}@kline_${interval}`,
      );
    stream.socket = socket;
    // Binance pushes kline updates at least every 2 s while a socket is healthy. If the socket stays open
    // but goes silent (half-open TCP, upstream hiccup), close it so onclose reconnects.
    let lastMessage = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastMessage > 20000) socket.close();
    }, 5000);
    socket.onmessage = event => {
      lastMessage = Date.now();
      let closed, payload;
      try {
        const message = JSON.parse(event.data),
          kline = futures ? message.data : message;
        if (!kline?.k) return;
        closed = kline.k.x;
        payload = futures ? JSON.stringify(kline) : event.data;
      } catch {
        return;
      }
      stream.pending = payload;
      // Forward at most twice a second; a closed candle (k.x) goes out immediately.
      if (closed) {
        clearTimeout(stream.timer);
        stream.timer = null;
        broadcast(stream, stream.pending);
        stream.pending = null;
        return;
      }
      if (!stream.timer)
        stream.timer = setTimeout(() => {
          stream.timer = null;
          if (stream.pending) broadcast(stream, stream.pending);
          stream.pending = null;
        }, 500);
    };
    socket.onclose = () => {
      clearInterval(watchdog);
      if (!stream.stopped) setTimeout(connect, 2500);
    };
    socket.onerror = () => socket.close();
  };
  stream.stop = () => {
    stream.stopped = true;
    clearTimeout(stream.timer);
    stream.socket?.close();
  };
  connect();
  return stream;
}

function tradeStream(symbol) {
  const stream = {
    clients: new Set(),
    last: null,
    stopped: false,
    socket: null,
    bucket: null,
    source: 'binance-futures',
  };
  const flush = setInterval(() => {
    if (!stream.bucket) return;
    broadcast(stream, JSON.stringify(stream.bucket));
    stream.bucket = null;
  }, 250);
  const connect = (venue = 'futures') => {
    if (stream.stopped) return;
    // USD-M market streams live under /market/ws; the legacy /ws path accepts the socket but stays silent.
    const url =
      venue === 'futures'
        ? `wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@aggTrade`
        : `wss://stream.binance.com:9443/ws/${symbol.toLowerCase()}@aggTrade`;
    const socket = new WebSocket(url);
    let receiving = false;
    stream.socket = socket;
    stream.source = venue === 'futures' ? 'binance-futures' : 'binance-spot';
    // First message must arrive within 8 s; afterwards close the socket if it goes silent for 60 s
    // (quiet alt-coins can legitimately pause for tens of seconds).
    let lastMessage = Date.now();
    const watchdog = setInterval(() => {
      const silent = Date.now() - lastMessage;
      if ((!receiving && silent > 8000) || silent > 60000) socket.close();
    }, 2000);
    socket.onmessage = event => {
      let t;
      try {
        t = JSON.parse(event.data);
      } catch {
        return;
      }
      receiving = true;
      lastMessage = Date.now();
      const price = +t.p,
        quote = price * +t.q;
      const bucket = stream.bucket || (stream.bucket = { p: price, b: 0, s: 0, n: 0, src: stream.source });
      bucket.p = price;
      bucket.n++;
      if (t.m) bucket.s += quote;
      else bucket.b += quote; // m = buyer is maker -> aggressive sell
    };
    socket.onclose = () => {
      clearInterval(watchdog);
      if (stream.stopped) return;
      setTimeout(() => connect(receiving ? venue : venue === 'futures' ? 'spot' : 'futures'), receiving ? 2500 : 500);
    };
    socket.onerror = () => socket.close();
  };
  stream.stop = () => {
    stream.stopped = true;
    clearInterval(flush);
    stream.socket?.close();
  };
  connect();
  return stream;
}

function relayStream(request, response) {
  const incoming = new URL(request.url, 'http://local');
  const kind = incoming.pathname.split('/')[2],
    symbol = incoming.searchParams.get('symbol');
  if (!SYMBOLS.has(symbol)) return send(response, 400, JSON.stringify({ error: 'Symbol not allowed' }));
  if (kind === 'kline') {
    const interval = incoming.searchParams.get('interval');
    if (!INTERVALS.has(interval)) return send(response, 400, JSON.stringify({ error: 'Interval not allowed' }));
    return openSse(request, response, `kline:${symbol}:${interval}`, () => klineStream(symbol, interval));
  }
  if (kind === 'trades') return openSse(request, response, `trades:${symbol}`, () => tradeStream(symbol));
  send(response, 404, JSON.stringify({ error: 'Unknown stream' }));
}

async function binanceHealth() {
  const probe = async url => {
    const started = Date.now();
    try {
      const r = await fetchUpstream(url);
      return { status: r.status, ms: Date.now() - started };
    } catch (error) {
      return { status: 0, error: error.message };
    }
  };
  const [spot, futures] = await Promise.all([probe(`${UPSTREAM.spot.base}/ping`), probe(`${UPSTREAM.fapi.base}/ping`)]);
  return {
    spot,
    futures,
    streams: streams.size,
    sseClients,
    cached: cache.size,
    cacheMB: +(cacheBytes / 1048576).toFixed(1),
  };
}

module.exports = { relayRest, relayStream, binanceHealth, validate, takeBudget, UPSTREAM };
