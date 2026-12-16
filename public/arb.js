// Entropy × Arcus arbitrage panel: read-only view of arb/run.js on the server via GET /api/arb.
// Reuses the 0xKia panel styles (bot.css) and helpers kiaUsd / kiaSigned / kiaPct / kiaTime / kiaTone / kiaWhy from bot.js.
const arb = { data: null, tab: 'market', symbol: null, chart: null };
const arbBp = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '--' : `${v >= 0 ? '+' : ''}${(v * 1e4).toFixed(d)}`);
const arbApr = hourly => (hourly === null || hourly === undefined ? '--' : `${hourly >= 0 ? '+' : ''}${(hourly * 24 * 365 * 100).toFixed(1)}%`);
const arbPx = p => (p ? (p >= 100 ? p.toFixed(2) : p.toFixed(3)) : '--');

async function loadArb() {
  try {
    const res = await fetch('/api/arb', { cache: 'no-store' });
    if (res.status === 404) {
      arb.data = null;
      $('arbStatus').textContent = '套利监控尚未运行';
      return renderArb();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    arb.data = await res.json();
    const run = arb.data.lastRun,
      ago = run ? Math.round((Date.now() - run.at) / 60000) : null;
    $('arbStatus').textContent = run
      ? `纸上交易 · 每分钟更新 · 上次 ${kiaTime(run.at)}（${ago} 分钟前）${ago > 5 ? ' · ⚠ 运行中断' : ''}${run.errors?.length ? ` · ${run.errors.length} 个标的数据失败` : ''}`
      : '纸上交易';
  } catch (error) {
    $('arbStatus').textContent = `无法读取套利状态：${error.message}`;
  }
  renderArb();
}

function renderArb() {
  const d = arb.data;
  if (!d) {
    ['arbTiles', 'arbPositions', 'arbRules'].forEach(id => ($(id).innerHTML = ''));
    $('arbLog').innerHTML = '<div class="kia-empty">等待服务器上的套利监控第一次运行</div>';
    return;
  }
  const s = d.summary,
    r = d.rules,
    days = Math.max(1, Math.round((Date.now() - d.createdAt) / 864e5)),
    symbols = Object.keys(d.symbols),
    tradable = symbols.filter(k => d.symbols[k].eval?.ok).length;
  if (!arb.symbol || !d.symbols[arb.symbol])
    arb.symbol =
      symbols.filter(k => d.symbols[k].eval?.ok).sort((x, y) => (d.symbols[y].eval.expected ?? -9) - (d.symbols[x].eval.expected ?? -9))[0] || symbols[0];
  $('arbTiles').innerHTML = [
    ['账户净值', kiaUsd(s.equity, 2), `本金 ${kiaUsd(d.capital)} · 第 ${days} 天 · 按立即平仓的价格计`],
    ['累计盈亏', `<span class="${kiaTone(s.pnl)}">${kiaSigned(s.pnl, 2)}</span>`, `<span class="${kiaTone(s.returnPct)}">${kiaPct(s.returnPct, 3)}</span> · 最大回撤 -${s.maxDrawdown.toFixed(2)}%`],
    ['资金费收入', `<span class="${kiaTone(s.fundingTotal)}">${kiaSigned(s.fundingTotal, 2)}</span>`, `持仓中 ${kiaSigned(s.fundingOpen, 2)} · 手续费 ${kiaUsd(s.fees, 2)}`],
    ['当前套利对', `${s.open} / ${r.maxPairs} 对`, `占用 ${kiaUsd(s.deployed)} · ${d.paused ? `<b class="neg">已暂停：${escapeHtml(d.pauseReason || '')}</b>` : '正常运行'}`],
    ['监控标的', `${tradable} / ${symbols.length} 个`, `两边都上线的美股 · ${symbols.length - tradable} 个数据不可用或报价偏离`],
  ]
    .map(([k, v, sub]) => `<div><small>${k}</small><strong>${v}</strong><span>${sub}</span></div>`)
    .join('');
  drawArbEquity();
  drawArbSpread();
  renderArbPositions();
  renderArbLog();
  $('arbRules').innerHTML =
    `<b>策略（全自动，纸上交易）</b>` +
    `<p><b>做法</b>：在 Arcus 用 USDG 买入美股代币（现货），同时在 Entropy（Hyperliquid 上的股票永续）做空同样股数。两条腿数量相同，股价涨跌互相抵消；Entropy 资金费为正时多头付给空头，这对组合每小时收取。</p>` +
    `<p><b>开仓</b>：① 资金费套利——过去 24h 和 7 天平均费率都为正、当前费率为正，且按较低的那个费率持有 ${r.holdHours / 24} 天的收入，扣掉现在开平一个来回的成本（Arcus 买卖价差含协议费与 gas + Entropy 盘口价差 + Entropy 吃单费 ${(r.entropyTaker * 1e4).toFixed(1)} bp × 2）后 ≥ ${(r.minEdge * 1e4).toFixed(0)} bp；② 价差套利——Entropy 买一比 Arcus 含费买入价高 ≥ ${(r.spreadEdge * 1e4).toFixed(0)} bp。每对 ${kiaUsd(r.pairNotional)}，空单 ${r.perpLeverage}x，最多 ${r.maxPairs} 对，始终留一对的保证金作备用金。</p>` +
    `<p><b>平仓</b>：资金费套利在 24h 平均费率转负、价格变化让立即平仓的收益达到预期的两倍、或持有满 ${r.maxHoldDays} 天时平仓；价差套利在价差收敛、收益达到预期时平仓。空单浮亏吃掉一半保证金时从备用金补仓（实盘需跨链转账），备用金不够且亏到 80% 时平仓。</p>` +
    `<p><b>数据</b>：Entropy 盘口与资金费来自 Hyperliquid API（io 市场），Arcus 价格来自其 Spot Router 的指示报价（${kiaUsd(r.pairNotional)} 的真实可成交量级，已含费用）。Arcus 与 Entropy 价格相差超过 ${(r.priceTolerance * 100).toFixed(0)}% 的标的（代币份额倍数不同或没有流动性）一律不交易。<b>没有接入钱包和私钥，不会下单。</b>Arcus 实际成交时会重新询价，会有额外滑点；美股休市时 Arcus 报价通常更宽。</p>`;
}

function renderArbMarket() {
  const d = arb.data,
    rows = Object.entries(d.symbols).sort(([, a], [, b]) => (b.eval?.ok ? 1 : 0) - (a.eval?.ok ? 1 : 0) || (b.eval?.expected ?? -9) - (a.eval?.expected ?? -9));
  const tone = { OPEN: 'pos', HOLD: 'pos', BLOCK: 'warn', WAIT: '', NODATA: 'warn' };
  return `<table class="heat-table kia-table arb-table"><thead><tr><th>股票</th><th>Entropy 买/卖</th><th>Arcus 买/卖（含费）</th><th>价差 bp</th><th>来回成本 bp</th><th>资金费年化 当前 / 7天</th><th>30 天空单累计</th><th>正费率</th><th>持有 ${d.rules.holdHours / 24} 天预期</th><th>状态</th></tr></thead><tbody>${rows
    .map(([symbol, s]) => {
      const e = s.eval || {},
        q = s.last,
        st = s.stats || {},
        fresh = e.ok;
      return `<tr data-symbol="${symbol}" class="${arb.symbol === symbol ? 'active' : ''}" title="${escapeHtml(s.signal?.detail || '')}"><td><b>${symbol}</b>${d.positions[symbol] ? ' <small class="pos">持有</small>' : ''}</td><td>${fresh ? `${arbPx(q.entropyBid)} / ${arbPx(q.entropyAsk)}` : '--'}</td><td>${fresh ? `${arbPx(q.arcusBuy)} / ${arbPx(q.arcusSell)}` : '--'}</td><td>${fresh ? arbBp((e.gapBuy + e.gapSell) / 2) : '--'}</td><td>${fresh ? arbBp(e.roundTrip) : '--'}</td><td><span class="${kiaTone(s.fundingNow)}">${arbApr(s.fundingNow)}</span> / <span class="${kiaTone(st.avg7d)}">${arbApr(st.avg7d)}</span></td><td class="${kiaTone(st.sum30d)}">${st.hours30d ? `${arbBp(st.sum30d, 0)} bp` : '--'}</td><td>${st.positiveShare !== null && st.positiveShare !== undefined ? `${(st.positiveShare * 100).toFixed(0)}%` : '--'}</td><td class="${kiaTone(e.expected)}">${fresh && e.expected !== null ? `${arbBp(e.expected)} bp` : '--'}</td><td class="arb-signal ${tone[s.signal?.type] ?? ''}">${escapeHtml(s.signal?.detail || '--')}</td></tr>`;
    })
    .join('')}</tbody></table><div class="kia-sub kia-sub-gap"><span>价差 = Arcus 买卖中间价相对 Entropy 中间价（正 = Arcus 更贵）· 来回成本 = 现在开仓再立即平仓的总成本 · 30 天空单累计 = 过去 30 天一直持有 Entropy 空单收到的资金费 · 点击一行看该股票 7 天价差走势</span></div>`;
}

function renderArbPositions() {
  const d = arb.data,
    rows = Object.values(d.positions);
  $('arbPositions').innerHTML = rows.length
    ? rows
        .map(p => {
          const q = d.symbols[p.symbol].last,
            spot = p.qty * q.arcusSell,
            perp = p.margin + p.qty * (p.perpPx - q.entropyAsk) - p.qty * q.entropyAsk * d.rules.entropyTaker,
            pnl = spot + perp + p.funding - p.spotCost - p.margin - p.fees;
          return `<details class="kia-pos"><summary><b>${p.symbol}</b><span>${p.kind === 'carry' ? '资金费' : '价差'} · ${p.qty.toFixed(3)} 股</span><span>现货 ${arbPx(p.spotPx)}→${arbPx(q.arcusSell)} · 空 ${arbPx(p.perpPx)}→${arbPx(q.entropyAsk)}</span><span>资金费 ${kiaSigned(p.funding, 2)}</span><strong class="${kiaTone(pnl)}">${kiaSigned(pnl, 2)}</strong></summary><small>${kiaTime(p.entryTime)} 开仓 · 开仓理由：</small>${kiaWhy(p.why)}</details>`;
        })
        .join('')
    : '<div class="kia-empty">空仓 · 等待资金费或价差覆盖成本</div>';
}

function renderArbLog() {
  const d = arb.data;
  document.querySelectorAll('#arbTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === arb.tab));
  if (arb.tab === 'market') {
    $('arbLog').innerHTML = renderArbMarket();
    $('arbLog')
      .querySelectorAll('tr[data-symbol]')
      .forEach(
        tr =>
          (tr.onclick = () => {
            arb.symbol = tr.dataset.symbol;
            renderArbLog();
            drawArbSpread();
          }),
      );
  } else if (arb.tab === 'daily') {
    $('arbLog').innerHTML = d.daily.length
      ? `<table class="heat-table kia-table"><thead><tr><th>日期（UTC）</th><th>开盘净值</th><th>收盘净值</th><th>当日盈亏</th><th>资金费收入</th><th>开仓</th><th>平仓</th><th>平仓盈亏</th></tr></thead><tbody>${d.daily
          .map(
            r =>
              `<tr><td>${r.date}</td><td>${kiaUsd(r.open, 2)}</td><td>${kiaUsd(r.close, 2)}</td><td class="${kiaTone(r.pnl)}">${kiaSigned(r.pnl, 2)} <small>${kiaPct(r.ret, 3)}</small></td><td class="${kiaTone(r.funding)}">${kiaSigned(r.funding, 2)}</td><td>${r.opened}</td><td>${r.closed}</td><td class="${kiaTone(r.realized)}">${r.closed ? kiaSigned(r.realized, 2) : '--'}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<div class="kia-empty">还没有完整的交易日</div>';
  } else if (arb.tab === 'trades') {
    const reason = { target: '达到预期', funding: '资金费转负', time: '持有到期', margin: '保证金不足', manual: '手动平仓' };
    $('arbLog').innerHTML = d.trades.length
      ? d.trades
          .map(
            t =>
              `<details class="kia-trade"><summary><b>${t.symbol}</b><span>${kiaTime(t.entryTime)} → ${kiaTime(t.exitTime)}</span><span>价格两腿 ${kiaSigned(t.priceLeg, 2)} · 资金费 ${kiaSigned(t.funding, 2)}</span><span>手续费 ${kiaUsd(t.fees, 2)}</span><span>${reason[t.reason] || t.reason}</span><strong class="${kiaTone(t.pnl)}">${kiaSigned(t.pnl, 2)} <small>${kiaPct(t.ret * 100, 2)}</small></strong></summary><small>开仓理由：</small>${kiaWhy(t.why)}</details>`,
          )
          .join('')
      : '<div class="kia-empty">还没有完成的套利</div>';
  } else {
    const label = { OPEN: '开仓', CLOSE: '平仓', MARGIN: '补保证金', PAUSE: '暂停', RESUME: '恢复' },
      cls = { OPEN: 'buy', CLOSE: 'exit', MARGIN: 'filter', PAUSE: 'pause', RESUME: 'buy' };
    $('arbLog').innerHTML = d.events.length
      ? `<div class="kia-events">${d.events.map(e => `<div class="kia-event ${cls[e.type] || ''}"><time>${kiaTime(e.t)}</time><b>${label[e.type] || e.type}</b><span>${e.symbol || '组合'}</span><p>${escapeHtml(e.msg)}</p></div>`).join('')}</div>`
      : '<div class="kia-empty">还没有事件</div>';
  }
}

// One y-axis for one measure each: account equity in $, and (separate chart) the gap vs the round-trip cost, both in bp.
function arbAxes(ctx, width, height, pad, min, max, t0, t1, fmtY) {
  const x = t => pad.l + ((t - t0) / (t1 - t0 || 1)) * (width - pad.l - pad.r),
    y = v => pad.t + ((max - v) / (max - min || 1)) * (height - pad.t - pad.b);
  ctx.font = '9px DM Mono';
  ctx.strokeStyle = '#17334f';
  ctx.fillStyle = '#7893ad';
  ctx.lineWidth = 1;
  [...new Set([min, (min + max) / 2, max])].forEach(v => {
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(width - pad.r, y(v));
    ctx.stroke();
    ctx.fillText(fmtY(v), 2, y(v) + 3);
  });
  ctx.fillText(kiaTime(t0), pad.l, height - 6);
  ctx.fillText(kiaTime(t1), width - pad.r - 62, height - 6);
  return { x, y };
}
function arbLine(ctx, pts, x, y, color, w = 2, dash = []) {
  ctx.setLineDash(dash);
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  let started = false;
  for (const [t, v] of pts) {
    if (v === null || !Number.isFinite(v)) {
      started = false;
      continue;
    }
    started ? ctx.lineTo(x(t), y(v)) : ctx.moveTo(x(t), y(v));
    started = true;
  }
  ctx.stroke();
  ctx.setLineDash([]);
}
function arbEmpty(ctx, pad, height, text) {
  ctx.fillStyle = '#7893ad';
  ctx.font = '10px DM Mono';
  ctx.fillText(text, pad.l, height / 2);
}
function drawArbEquity() {
  const d = arb.data,
    { context: ctx, width, height } = setupCanvas('arbEquity', 170),
    pts = d.equity,
    pad = { l: 56, r: 74, t: 12, b: 22 };
  ctx.clearRect(0, 0, width, height);
  if (pts.length < 2) return arbEmpty(ctx, pad, height, '净值曲线将在有两个记录点后出现');
  const values = pts.map(p => p.eq).concat(d.capital),
    { x, y } = arbAxes(ctx, width, height, pad, Math.min(...values), Math.max(...values), pts[0].t, pts.at(-1).t, v => kiaUsd(v, 0));
  arbLine(
    ctx,
    pts.map(p => [p.t, p.eq]),
    x,
    y,
    '#58b8ff',
  );
  ctx.fillStyle = '#e8f2fb';
  ctx.fillText(kiaPct((pts.at(-1).eq / d.capital - 1) * 100, 3), width - pad.r + 6, y(pts.at(-1).eq) + 3);
}
function drawArbSpread() {
  const d = arb.data,
    s = d.symbols[arb.symbol],
    { context: ctx, width, height } = setupCanvas('arbSpread', 170),
    pad = { l: 56, r: 74, t: 12, b: 22 };
  $('arbSpreadLabel').textContent = `${arb.symbol || '--'} · Arcus 相对 Entropy 价差 vs 来回成本（bp，7 天，每 15 分钟）`;
  ctx.clearRect(0, 0, width, height);
  const h = s?.history || [];
  if (h.length < 2) return arbEmpty(ctx, pad, height, h.length ? '数据积累中（每 15 分钟一个点）' : '该标的没有可用的两边报价');
  const values = h.flatMap(p => [p[1], p[2], -p[2]]).filter(Number.isFinite).concat(0),
    { x, y } = arbAxes(ctx, width, height, pad, Math.min(...values), Math.max(...values), h[0][0], h.at(-1)[0], v => `${v.toFixed(0)} bp`);
  // ± round-trip cost: the gap has to move further than this for a spread trade to pay
  arbLine(
    ctx,
    h.map(p => [p[0], p[2]]),
    x,
    y,
    '#7893ad',
    1.2,
    [4, 3],
  );
  arbLine(
    ctx,
    h.map(p => [p[0], -p[2]]),
    x,
    y,
    '#7893ad',
    1.2,
    [4, 3],
  );
  arbLine(
    ctx,
    h.map(p => [p[0], p[1]]),
    x,
    y,
    '#58b8ff',
  );
  const last = h.at(-1);
  ctx.fillStyle = '#e8f2fb';
  ctx.fillText(`价差 ${last[1].toFixed(1)}`, width - pad.r + 6, y(last[1]) + 3);
  ctx.fillStyle = '#9fb7ca';
  ctx.fillText(`±成本 ${last[2].toFixed(0)}`, width - pad.r + 6, y(last[2]) + 3);
}

function initArb() {
  document.querySelectorAll('#arbTabs button').forEach(
    b =>
      (b.onclick = () => {
        arb.tab = b.dataset.tab;
        if (arb.data) renderArbLog();
      }),
  );
  addEventListener('resize', () => {
    if (!arb.data) return;
    drawArbEquity();
    drawArbSpread();
  });
  loadArb();
  setInterval(loadArb, 60000);
}
