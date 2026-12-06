// Binance relay: visitors never talk to Binance directly (blocked in mainland China, 451 in the US).
//   REST    GET /bapi/{spot|fapi|fdata}/<endpoint>?...   -> api.binance.com/api/v3, fapi.binance.com/fapi/v1, fapi.binance.com/futures/data
//   Streams GET /bstream/kline?symbol=&interval=          -> SSE, one shared upstream kline socket per stream
//           GET /bstream/trades?symbol=                   -> SSE, futures aggTrade aggregated into 250 ms buckets (spot fallback)
// Responses are cached briefly and identical in-flight requests are merged, so many visitors cost
// Binance about the same request weight as one.

const SYMBOLS = new Set(
  ['BTC', 'ETH', 'SUI', 'SOL', 'ZEC', 'NEAR', 'XRP', 'BNB', 'HYPE', 'TRX', 'WLD'].map(asset => `${asset}USDT`),
);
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
const UPSTREAM = {
  spot: {
    base: 'https://api.binance.com/api/v3',
    endpoints: { klines: 2000, 'ticker/24hr': 4000, depth: 1500, 'ticker/price': 2000 },
  },
  fapi: {
    base: 'https://fapi.binance.com/fapi/v1',
    endpoints: {
      openInterest: 5000,
      premiumIndex: 4000,
      'ticker/24hr': 5000,
      fundingRate: 300000,
      fundingInfo: 3600000,
      klines: 3000,
      aggTrades: 1000,
    },
  },
  fdata: {
    base: 'https://fapi.binance.com/futures/data',
    endpoints: {
      openInterestHist: 60000,
      globalLongShortAccountRatio: 60000,
      topLongShortPositionRatio: 60000,
      takerlongshortRatio: 60000,
      basis: 60000,
    },
  },
};

const zlib = require('zlib');
const cache = new Map();
const inflight = new Map();

function send(response, status, body, maxAge = 0, request = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': maxAge ? `public, max-age=${Math.floor(maxAge / 1000)}` : 'no-store',
    Vary: 'Accept-Encoding',
  };
  // Kline JSON compresses ~5-8x; this matters a lot on slow links between visitors and the server.
  if (request && body.length > 1024 && /\bgzip\b/.test(request.headers['accept-encoding'] || '')) {
    headers['Content-Encoding'] = 'gzip';
    body = zlib.gzipSync(body, { level: 6 });
  }
  response.writeHead(status, headers);
  response.end(body);
}

async function fetchUpstream(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'KiaTrading/1.0' },
    signal: AbortSignal.timeout(12000),
  });
  return { status: res.status, body: await res.text() };
}

// Resolve one relayed path such as "/bapi/spot/klines?symbol=BTCUSDT&interval=1h" -> { status, body, ttl }.
async function resolve(pathWithQuery) {
  const incoming = new URL(pathWithQuery, 'http://local');
  const [, prefix, venue, ...rest] = incoming.pathname.split('/');
  const endpoint = rest.join('/'),
    upstream = prefix === 'bapi' ? UPSTREAM[venue] : null,
    ttl = upstream?.endpoints[endpoint];
  if (!ttl) return { status: 404, body: JSON.stringify({ error: 'Endpoint not relayed' }), ttl: 0 };
  const symbol = incoming.searchParams.get('symbol') || incoming.searchParams.get('pair');
  if (symbol && !SYMBOLS.has(symbol))
    return { status: 400, body: JSON.stringify({ error: 'Symbol not allowed' }), ttl: 0 };
  // Historical pages (explicit endTime) never change, so they can be cached for much longer.
  const effectiveTtl = incoming.searchParams.has('endTime') ? 600000 : ttl;
  const url = `${upstream.base}/${endpoint}${incoming.search}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < effectiveTtl) return { status: hit.status, body: hit.body, ttl: effectiveTtl };
  try {
    if (!inflight.has(url))
      inflight.set(
        url,
        fetchUpstream(url).finally(() => inflight.delete(url)),
      );
    const result = await inflight.get(url);
    if (result.status === 200) {
      cache.set(url, { ...result, at: Date.now() });
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
    }
    return { ...result, ttl: result.status === 200 ? effectiveTtl : 0 };
  } catch (error) {
    return { status: 502, body: JSON.stringify({ error: 'Binance unreachable', detail: error.message }), ttl: 0 };
  }
}

async function relayRest(request, response) {
  if (request.url === '/bapi/batch') return relayBatch(request, response);
  const result = await resolve(request.url);
  send(response, result.status, result.body, result.ttl, request);
}

// POST /bapi/batch  body: ["/bapi/spot/...", ...]  ->  [{ status, body }, ...]
// Lets the browser fetch dozens of endpoints in one round trip, which matters behind slow tunnels
// and HTTP/1.1 proxies where the per-host connection limit would otherwise queue requests.
const MAX_BATCH = 60;
function relayBatch(request, response) {
  if (request.method !== 'POST') return send(response, 405, JSON.stringify({ error: 'POST only' }));
  let raw = '';
  request.setEncoding('utf8');
  request.on('data', chunk => {
    raw += chunk;
    if (raw.length > 64 * 1024) request.destroy();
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

function openSse(request, response, key, factory) {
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
    const socket = new WebSocket(`wss://stream.binance.com:9443/ws/${symbol.toLowerCase()}@kline_${interval}`);
    stream.socket = socket;
    socket.onmessage = event => {
      stream.pending = event.data;
      // Forward at most twice a second; a closed candle (k.x) goes out immediately.
      if (JSON.parse(event.data).k?.x) {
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
    const watchdog = setTimeout(() => {
      if (!receiving) socket.close();
    }, 8000);
    socket.onmessage = event => {
      receiving = true;
      const t = JSON.parse(event.data),
        price = +t.p,
        quote = price * +t.q;
      const bucket = stream.bucket || (stream.bucket = { p: price, b: 0, s: 0, n: 0, src: stream.source });
      bucket.p = price;
      bucket.n++;
      if (t.m) bucket.s += quote;
      else bucket.b += quote; // m = buyer is maker -> aggressive sell
    };
    socket.onclose = () => {
      clearTimeout(watchdog);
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
  return { spot, futures, streams: streams.size, cached: cache.size };
}

module.exports = { relayRest, relayStream, binanceHealth };
