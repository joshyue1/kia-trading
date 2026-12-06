const test = require('node:test');
const assert = require('node:assert/strict');
const { validate } = require('../binance-relay.js');
const { marketSimilarity, normalizedNumbers, kalshiPrice, cached } = require('../server.js');

const q = s => new URLSearchParams(s);
const KLINES = ['symbol', 'interval', 'limit', 'endTime'];

test('relay accepts the dashboard queries', () => {
  assert.equal(validate(q('symbol=BTCUSDT&interval=1h&limit=1000'), KLINES), null);
  assert.equal(validate(q('symbol=ETHUSDT&interval=15m&limit=1000&endTime=1764999959999'), KLINES), null);
  assert.equal(validate(q('pair=BTCUSDT&contractType=PERPETUAL&period=5m&limit=1'), ['pair', 'contractType', 'period', 'limit']), null);
});

test('relay rejects anything that would fragment the cache', () => {
  const status = s => validate(q(s), KLINES)?.status;
  assert.equal(status('symbol=BTCUSDT&interval=1h&limit=999'), 400);
  assert.equal(status('symbol=BTCUSDT&interval=1h&limit=1000&cb=123'), 400);
  assert.equal(status('symbol=BTCUSDT&interval=1h&limit=1000&endTime=1765000000001'), 400);
  assert.equal(status('symbol=BTCUSDT&interval=1h&limit=1000&endTime=99999999999999'), 400);
  assert.equal(status('symbol=BTCUSDT&symbol=ETHUSDT&interval=1h'), 400);
  assert.equal(status('symbol=DOGEUSDT&interval=1h&limit=2'), 400);
  assert.equal(status('symbol=BTCUSDT&interval=7m&limit=2'), 400);
});

test('market matching requires the same strike numbers', () => {
  assert.deepEqual(normalizedNumbers('Bitcoin above $100k'), [100000]);
  assert.equal(marketSimilarity('Bitcoin above $100k on Friday', 'Bitcoin above 95,000 on Friday'), 0);
  assert.ok(marketSimilarity('Bitcoin above $100k on Friday', 'Bitcoin above 100,000 Friday') > 0.42);
});

test('kalshiPrice prefers dollar fields and falls back to cents', () => {
  assert.equal(kalshiPrice({ yes_bid_dollars: '0.4100' }, 'yes_bid'), 0.41);
  assert.equal(kalshiPrice({ yes_bid: 37 }, 'yes_bid'), 0.37);
  assert.ok(Number.isNaN(kalshiPrice({}, 'yes_bid')));
});

test('cached() merges concurrent callers and does not cache failures', async () => {
  let calls = 0;
  const load = () => new Promise(r => setTimeout(() => r(++calls), 10));
  const [a, b] = await Promise.all([cached('t1', 1000, load), cached('t1', 1000, load)]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await cached('t1', 1000, load), 1);
  let fails = 0;
  const boom = () => Promise.reject(new Error(`fail ${++fails}`));
  await assert.rejects(cached('t2', 1000, boom));
  await assert.rejects(cached('t2', 1000, boom));
  assert.equal(fails, 2);
});
