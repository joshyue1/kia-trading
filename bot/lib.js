// Load the dashboard's browser scripts in Node. backtest.js borrows two helpers from app.js; define them the same way.
global.ema =
  global.ema ||
  ((values, n) => {
    const out = [],
      k = 2 / (n + 1);
    values.forEach((v, i) => out.push(i ? v * k + out[i - 1] * (1 - k) : v));
    return out;
  });
global.periodsPerYear =
  global.periodsPerYear ||
  (frame => {
    const mins = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '45m': 45, '1h': 60, '2h': 120, '4h': 240, '1d': 1440 }[frame];
    return 525600 / mins;
  });

const bt = require('../public/backtest.js');
const fx = require('../public/factor.js');

module.exports = { bt, fx };
