const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { relayRest, relayStream, binanceHealth } = require('./binance-relay');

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

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function proxyPolymarket(request, response) {
  const incoming = new URL(request.url, 'http://local');
  const limit = Math.min(500, Math.max(1, Number(incoming.searchParams.get('limit')) || 500));
  const upstreamPath = `/trades?limit=${limit}&takerOnly=true`;
  const options = {
    hostname: 'data-api.polymarket.com',
    path: upstreamPath,
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'KiaTrading/1.0' },
    timeout: 15000,
  };
  const upstream = https.request(options, result => {
    let body = '';
    result.setEncoding('utf8');
    result.on('data', chunk => (body += chunk));
    result.on('end', () => {
      if (result.statusCode < 200 || result.statusCode >= 300)
        return json(response, 502, { error: 'Polymarket upstream error', status: result.statusCode });
      try {
        json(response, 200, JSON.parse(body));
      } catch {
        json(response, 502, { error: 'Invalid Polymarket response' });
      }
    });
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', error => json(response, 502, { error: 'Polymarket unavailable', detail: error.message }));
  upstream.end();
}

function requestText(hostname, requestPath, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const upstream = https.request(
      {
        hostname,
        path: requestPath,
        method: 'GET',
        headers: { Accept: 'application/json,text/html;q=0.9,*/*;q=0.8', 'User-Agent': 'Mozilla/5.0 KiaTrading/1.0' },
        timeout,
      },
      result => {
        let body = '';
        result.setEncoding('utf8');
        result.on('data', chunk => (body += chunk));
        result.on('end', () =>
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

async function serveIbit(response) {
  try {
    const html = await requestText('www.ishares.com', '/us/products/333011/ishares-bitcoin-trust-etf');
    const navMatch = html.match(/&quot;navAmount&quot;[\s\S]{0,1200}?&quot;value&quot;:([0-9.]+)/);
    const closeMatch = html.match(
      /&quot;closingPrice&quot;[\s\S]{0,700}?&quot;formattedValue&quot;:&quot;([0-9.]+)&quot;[\s\S]{0,500}?&quot;formattedAsOfDate&quot;:&quot;([^&]+)&quot;/,
    );
    const premiumMatch = html.match(
      /&quot;premiumDiscountClosingPriceNavPercent&quot;[\s\S]{0,700}?&quot;formattedValue&quot;:&quot;(-?[0-9.]+)&quot;/,
    );
    if (!navMatch || !closeMatch) throw new Error('Official IBIT fields not found');
    json(response, 200, {
      symbol: 'IBIT',
      nav: Number(navMatch[1]),
      closingPrice: Number(closeMatch[1]),
      asOf: closeMatch[2],
      premiumPercent: premiumMatch ? Number(premiumMatch[1]) : null,
      source: 'BlackRock iShares',
    });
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

async function servePredictionPairs(response) {
  try {
    const [polyRaw, kalshiRaw] = await Promise.all([
      requestText(
        'gamma-api.polymarket.com',
        '/events?active=true&closed=false&limit=200&order=endDate&ascending=true',
      ),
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
        if (yesIndex < 0 || !quotes.every(quote => Number.isFinite(quote.bid) && Number.isFinite(quote.ask)))
          return null;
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
    json(response, 200, { markets, source: 'Polymarket CLOB + Kalshi public API', asOf: new Date().toISOString() });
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
  fs.readFile(filePath, (error, data) => {
    if (error) return response.writeHead(error.code === 'ENOENT' ? 404 : 500).end('Not found');
    response.writeHead(200, {
      'Content-Type': mime[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    response.end(data);
  });
}

http
  .createServer((request, response) => {
    if (request.url.startsWith('/api/polymarket/trades')) return proxyPolymarket(request, response);
    if (request.url === '/api/strategy/ibit') return serveIbit(response);
    if (request.url === '/api/strategy/polymarket-pairs') return servePredictionPairs(response);
    if (request.url.startsWith('/bapi/')) return relayRest(request, response);
    if (request.url.startsWith('/bstream/')) return relayStream(request, response);
    if (request.url === '/api/health')
      return binanceHealth().then(binance => json(response, 200, { status: 'ok', binance }));
    serveStatic(request, response);
  })
  .listen(port, host, () => console.log(`Bluetraders: http://${host}:${port}`));
