const test = require('node:test');
const assert = require('node:assert/strict');
const { validate } = require('../binance-relay.js');
const { cached } = require('../server.js');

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
  assert.equal(status('symbol=PEPEUSDT&interval=1h&limit=2'), 400);
  assert.equal(status('symbol=BTCUSDT&interval=7m&limit=2'), 400);
});

test('relay only passes whitelisted DEX token addresses', () => {
  assert.equal(validate(q('address=GWTP6M5bxhaJ1k2Kxvf8hhYaHE6jZMhh4cKzFuCpnc83'), ['address']), null);
  assert.equal(validate(q('address=So11111111111111111111111111111111111111112'), ['address'])?.status, 400);
  assert.equal(validate(q('address=GWTP6M5bxhaJ1k2Kxvf8hhYaHE6jZMhh4cKzFuCpnc83&x=1'), ['address'])?.status, 400);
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
