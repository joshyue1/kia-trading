// 0xKia Bot panel: read-only view of the paper trading bot (bot/run.js on the server) via GET /api/bot.
const kia = { account: 'main', data: null, tab: 'daily', openTrade: null, chart: null };
const KIA_ACCOUNTS = { main: { label: '主账户 · 趋势 1h', every: 60 }, scalp: { label: '影子账户 · 短线 5m', every: 5 } };
const kiaSide = side => (side < 0 ? '<b class="neg">空</b>' : '<b class="pos">多</b>');
const kiaUsd = (v, d = 0) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const kiaSigned = (v, d = 0) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const kiaPct = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
const kiaPrice = p => (p >= 1000 ? fmt(p, 1) : p >= 1 ? fmt(p, 3) : fmt(p, 5));
const kiaTime = t => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const kiaTone = v => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const kiaAsset = s => (s ? s.replace('USDT', '') : '组合');

async function loadKia() {
  try {
    const account = kia.account,
      res = await fetch(`/api/bot${account === 'main' ? '' : `?account=${account}`}`, { cache: 'no-store' });
    if (account !== kia.account) return; // switched while loading
    if (res.status === 404) {
      kia.data = null;
      $('kiaStatus').textContent = '机器人尚未运行';
      return renderKia();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    kia.data = await res.json();
    const run = kia.data.lastRun,
      ago = run ? Math.round((Date.now() - run.at) / 60000) : null;
    $('kiaStatus').textContent = run
      ? `纸上交易 · 上次运行 ${kiaTime(run.at)}（${ago} 分钟前）${ago > KIA_ACCOUNTS[account].every * 1.5 + 5 ? ' · ⚠ 运行中断' : ''}${run.errors?.length ? ` · ${run.errors.length} 个币数据失败` : ''}`
      : '纸上交易';
  } catch (error) {
    $('kiaStatus').textContent = `无法读取机器人状态：${error.message}`;
  }
  renderKia();
}

function renderKia() {
  const d = kia.data;
  if (!d) {
    ['kiaTiles', 'kiaPositions', 'kiaSymbols', 'kiaLog', 'kiaRules'].forEach(id => ($(id).innerHTML = ''));
    $('kiaLog').innerHTML = '<div class="kia-empty">等待服务器上的 0xKia Bot 第一次运行</div>';
    setupCanvas('kiaEquity', 190).context.clearRect(0, 0, 9999, 999);
    return;
  }
  const s = d.summary,
    started = kiaTime(d.createdAt),
    days = Math.max(1, Math.round((Date.now() - d.createdAt) / 864e5));
  $('kiaTiles').innerHTML = [
    ['账户净值', kiaUsd(s.equity, 2), `本金 ${kiaUsd(d.capital)} · ${started} 开始，第 ${days} 天`],
    ['累计盈亏', `<span class="${kiaTone(s.pnl)}">${kiaSigned(s.pnl, 2)}</span>`, `<span class="${kiaTone(s.returnPct)}">${kiaPct(s.returnPct)}</span> · 同期等权持有 ${kiaPct(s.holdPct)}`],
    ['最大回撤', `-${s.maxDrawdown.toFixed(2)}%`, `回撤 ${(d.risk.maxDrawdown * 100).toFixed(0)}% 自动暂停 · 日亏 ${(d.risk.maxDailyLoss * 100).toFixed(0)}% 当日熔断`],
    ['当前仓位', `${s.open} 个 · ${s.gross.toFixed(2)}x`, `${s.short !== undefined && (s.long || s.short) ? `多 ${s.long} · 空 ${s.short} · ` : ''}总杠杆上限 ${d.risk.maxGross.toFixed(1)}x · ${d.paused ? `<b class="neg">已暂停：${escapeHtml(d.pauseReason || '')}</b>` : d.breaker ? '<b class="neg">今日已熔断</b>' : '正常运行'}`],
    ['已平仓交易', `${s.trades} 笔`, s.trades ? `胜率 ${s.winRate.toFixed(0)}% · 手续费 ${kiaUsd(s.fees, 2)} · 资金费 ${kiaSigned(-s.funding, 2)}` : '还没有完成的交易'],
  ]
    .map(([k, v, sub]) => `<div><small>${k}</small><strong>${v}</strong><span>${sub}</span></div>`)
    .join('');
  drawKiaEquity();
  renderKiaPositions();
  renderKiaSymbols();
  renderKiaLog();
  const books = d.books || [];
  $('kiaRules').innerHTML =
    `<b>交易规则（全自动，不需要人工确认）</b>` +
    (d.account === 'scalp'
      ? `<p class="kia-warn">影子账户：按你的要求「有机会就做短线」单独试跑。上线前用过去 90 天真实数据回放，5m 短线扣费后亏损（−$2,366，胜率 22%，手续费吃掉大部分），所以它和主账户的钱完全分开，只用来积累真实的新数据。几周后若它持续赚钱，再考虑并入主账户。</p>`
      : '') +
    books
      .map(
        b =>
          `<p><b>${b.name}</b>：${b.frame} 收盘确认的增强策略——${b.sides.includes(-1) ? '做多：突破布林上轨且站上 EMA200；做空：跌破布林下轨且在 EMA200 之下（规则镜像）' : '突破布林上轨且站上 EMA200'}，并通过趋势排列、波动扩张、量能、主动资金流、OI 杠杆五道闸门；必须与 ${b.trendFrame} 趋势同向；因子决策反向时禁止开仓。${b.intrabarStop ? '<b>每分钟检查实时价格，触及止损立即平仓</b>，不等 K 线收盘。' : '离场在 1h 收盘时判断。'}</p><ul>${b.tiers
            .map(t => `<li><b>${t.name}</b> 风险 ${(t.risk * 100).toFixed(2)}% · 最高 ${t.cap.toFixed(2)}x：${t.rule}</li>`)
            .join('')}</ul>`,
      )
      .join('') +
    `<p>仓位：按风险定仓——打到初始 ATR 止损只亏上表的净值比例。每个币同时最多一笔，总仓位 ≤ ${d.risk.maxGross}x；日亏 ${(d.risk.maxDailyLoss * 100).toFixed(0)}% 当日停开新仓；从高点回撤 ${(d.risk.maxDrawdown * 100).toFixed(0)}% 自动暂停。</p>` +
    `<p>离场：收盘穿越 EMA50、ATR ${d.params.trailAtr}x 移动止损、反向突破布林带且越过 EMA200，或杠杆过热且资金反向。</p>` +
    `<p>成交：决策时的 Binance 永续标记价 ± 滑点（BTC/ETH 0.02%，主流 0.04%，其余 0.08%）+ 0.05% 手续费；持仓跨过结算时点按真实资金费率计费（多头付正费率，空头收）。<b>纸上交易，没有接入下单接口和 API 密钥。</b></p>`;
}

function drawKiaEquity() {
  const d = kia.data,
    { context: ctx, width, height } = setupCanvas('kiaEquity', 190),
    pts = d.equity,
    pad = { l: 52, r: 86, t: 14, b: 22 };
  ctx.clearRect(0, 0, width, height);
  if (pts.length < 2) {
    ctx.fillStyle = '#7893ad';
    ctx.font = '10px DM Mono';
    ctx.fillText('净值曲线将在有两个记录点后出现', pad.l, height / 2);
    kia.chart = null;
    return;
  }
  const values = pts.flatMap(p => [p.eq, p.hold]).concat(d.capital),
    min = Math.min(...values),
    max = Math.max(...values),
    range = max - min || 1,
    t0 = pts[0].t,
    t1 = pts.at(-1).t,
    x = t => pad.l + ((t - t0) / (t1 - t0 || 1)) * (width - pad.l - pad.r),
    y = v => pad.t + ((max - v) / range) * (height - pad.t - pad.b);
  ctx.font = '9px DM Mono';
  ctx.strokeStyle = '#17334f';
  ctx.fillStyle = '#7893ad';
  [...new Set([min, d.capital, max])].forEach(v => {
    ctx.beginPath();
    ctx.moveTo(pad.l, y(v));
    ctx.lineTo(width - pad.r, y(v));
    ctx.stroke();
    ctx.fillText(kiaUsd(v), 2, y(v) + 3);
  });
  ctx.fillText(kiaTime(t0), pad.l, height - 6);
  ctx.fillText(kiaTime(t1), width - pad.r - 62, height - 6);
  const line = (key, color, w, dash) => {
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = w;
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p[key])) : ctx.moveTo(x(p.t), y(p[key]))));
    ctx.stroke();
    ctx.setLineDash([]);
  };
  line('hold', '#7893ad', 1.2, [4, 3]);
  line('eq', '#58b8ff', 2, []);
  // trade markers on the bot line
  for (const t of d.trades) {
    if (t.exitTime < t0) continue;
    const p = pts.reduce((best, q) => (Math.abs(q.t - t.exitTime) < Math.abs(best.t - t.exitTime) ? q : best), pts[0]);
    ctx.fillStyle = t.pnl >= 0 ? '#3dd6a0' : '#ff6f7d';
    ctx.strokeStyle = '#0a1d34';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x(p.t), y(p.eq), 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  const last = pts.at(-1),
    yEq = y(last.eq),
    yHold = Math.abs(y(last.hold) - yEq) < 12 ? yEq + (y(last.hold) >= yEq ? 12 : -12) : y(last.hold);
  ctx.fillStyle = '#e8f2fb';
  ctx.fillText(`0xKia ${kiaPct((last.eq / d.capital - 1) * 100)}`, width - pad.r + 6, yEq + 3);
  ctx.fillStyle = '#9fb7ca';
  ctx.fillText(`持有 ${kiaPct((last.hold / d.capital - 1) * 100)}`, width - pad.r + 6, yHold + 3);
  kia.chart = { pts, x, y, pad, width, height };
}
function kiaHover(event) {
  const c = kia.chart,
    tip = $('kiaTip');
  if (!c) return;
  const px = event.clientX - $('kiaEquity').getBoundingClientRect().left;
  if (px < c.pad.l || px > c.width - c.pad.r) return kiaLeave();
  const p = c.pts.reduce((best, q) => (Math.abs(c.x(q.t) - px) < Math.abs(c.x(best.t) - px) ? q : best), c.pts[0]);
  drawKiaEquity();
  const ctx = $('kiaEquity').getContext('2d');
  ctx.strokeStyle = '#3a5b7c';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(c.x(p.t), c.pad.t);
  ctx.lineTo(c.x(p.t), c.height - c.pad.b);
  ctx.stroke();
  tip.hidden = false;
  tip.innerHTML = `<b>${kiaTime(p.t)}</b><span><i class="sw strat"></i>0xKia ${kiaUsd(p.eq, 2)}</span><span><i class="sw hold"></i>持有 ${kiaUsd(p.hold, 2)}</span><span>仓位 ${(p.gross ?? 0).toFixed(2)}x</span>`;
  tip.style.left = `${Math.min(c.x(p.t) + 10, c.width - 150)}px`;
}
function kiaLeave() {
  $('kiaTip').hidden = true;
  if (kia.data) drawKiaEquity();
}

function kiaWhy(lines) {
  return `<ul class="kia-why">${(lines || []).map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`;
}
function renderKiaPositions() {
  const d = kia.data,
    rows = Object.entries(d.positions);
  $('kiaPositions').innerHTML = rows.length
    ? rows
        .map(([, p]) => {
          const symbol = p.symbol,
            side = p.side,
            price = d.symbols[symbol].price ?? p.entryPrice,
            pnl = side * p.qty * (price - p.entryPrice) - p.fees - p.funding;
          return `<details class="kia-pos"><summary><b>${kiaAsset(symbol)} ${kiaSide(side)}</b><span>${p.tierName} · ${p.leverage.toFixed(2)}x · ${kiaUsd(p.notional)}</span><span>开 ${kiaPrice(p.entryPrice)} → 现 ${kiaPrice(price)}</span><span>止损 ${p.stop ? kiaPrice(p.stop) : '--'}</span><strong class="${kiaTone(pnl)}">${kiaSigned(pnl, 2)}</strong></summary><small>${kiaTime(p.entryTime)} 开仓 · 买入理由：</small>${kiaWhy(p.why)}</details>`;
        })
        .join('')
    : '<div class="kia-empty">空仓 · 等待确认的信号</div>';
}
function renderKiaSymbols() {
  const d = kia.data,
    type = { BUY: 'pos', SELL: 'neg', EXIT: '', HOLD: 'pos', FILTER: 'warn', STALE: 'warn', NONE: '' },
    book = d.books?.[0],
    tf = book?.trendFrame || '4h';
  $('kiaSymbols').innerHTML = Object.entries(d.symbols)
    .map(([symbol, s]) => {
      const signal = s.books?.[book?.key]?.signal,
        trendInfo = s.trend?.[tf],
        trend = trendInfo ? `${tf} ${trendInfo.up ? '多头' : trendInfo.down ? '空头' : '无排列'}` : `${tf} --`,
        veto = s.veto ? `因子 ${s.veto.label}` : '因子待算',
        held = Object.values(d.positions).some(p => p.symbol === symbol);
      return `<div class="kia-sym ${held ? 'held' : ''}" title="${escapeHtml(signal?.detail || '')}\n${escapeHtml(trendInfo?.detail || '')}\n${escapeHtml(s.veto?.reason || '')}"><b>${kiaAsset(symbol)}</b><span class="${type[signal?.type] ?? ''}">${escapeHtml(signal?.detail || '--')}</span><small>${trend} · ${veto}</small></div>`;
    })
    .join('');
}
function renderKiaLog() {
  const d = kia.data;
  document.querySelectorAll('#kiaTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === kia.tab));
  if (kia.tab === 'daily') {
    $('kiaLog').innerHTML = d.daily.length
      ? `<table class="heat-table kia-table"><thead><tr><th>日期（UTC）</th><th>开盘净值</th><th>收盘净值</th><th>当日盈亏</th><th>开仓（多/空）</th><th>平仓</th><th>平仓盈亏</th></tr></thead><tbody>${d.daily
          .map(
            r =>
              `<tr><td>${r.date}</td><td>${kiaUsd(r.open ?? d.capital, 2)}</td><td>${kiaUsd(r.close ?? d.capital, 2)}</td><td class="${kiaTone(r.pnl)}">${kiaSigned(r.pnl, 2)} <small>${kiaPct(r.ret)}</small></td><td>${r.entries}${r.entries ? ` <small>${r.long}/${r.short}</small>` : ''}</td><td>${r.exits}${r.exits ? ` <small>胜 ${r.wins}</small>` : ''}</td><td class="${kiaTone(r.realized)}">${r.exits ? kiaSigned(r.realized, 2) : '--'}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<div class="kia-empty">还没有完整的交易日</div>';
  } else if (kia.tab === 'trades') {
    $('kiaLog').innerHTML = d.trades.length
      ? d.trades
          .map(
            (t, k) =>
              `<details class="kia-trade"${kia.openTrade === k ? ' open' : ''} data-k="${k}"><summary><b>${kiaAsset(t.symbol)} ${kiaSide(t.side)}</b><span>${kiaTime(t.entryTime)} → ${kiaTime(t.exitTime)}</span><span>${kiaPrice(t.entryPrice)} → ${kiaPrice(t.exitPrice)} <small>${kiaPct(t.move)}</small></span><span>${t.tier} · ${t.leverage.toFixed(2)}x</span><span>${escapeHtml(EXIT_REASON_LABEL[t.reason] || t.reason)}</span><strong class="${kiaTone(t.pnl)}">${kiaSigned(t.pnl, 2)} <small>${kiaPct(t.ret)}</small></strong></summary><small>买入理由：</small>${kiaWhy(t.why)}<small>费用：手续费 ${kiaUsd(t.fees, 2)} · 资金费 ${kiaSigned(-t.funding, 2)}</small></details>`,
          )
          .join('')
      : '<div class="kia-empty">还没有完成的交易</div>';
    document.querySelectorAll('.kia-trade').forEach(el => el.addEventListener('toggle', () => el.open && (kia.openTrade = +el.dataset.k)));
  } else {
    const label = { BUY: '开多', SELL: '开空', EXIT: '平仓', FILTER: '拦截', STALE: '过时', BREAKER: '熔断', PAUSE: '暂停', RESUME: '恢复', ADD: '新增', ERROR: '错误' };
    $('kiaLog').innerHTML = d.events.length
      ? `<div class="kia-events">${d.events
          .map(
            e =>
              `<div class="kia-event ${e.type.toLowerCase()}"><time>${kiaTime(e.t)}</time><b>${label[e.type] || e.type}</b><span>${kiaAsset(e.symbol)}</span><p>${escapeHtml(e.msg)}</p></div>`,
          )
          .join('')}</div>`
      : '<div class="kia-empty">还没有事件</div>';
  }
}
const EXIT_REASON_LABEL = {
  band: '反向突破布林带',
  ema50: '穿越 EMA50',
  trail: '移动止损',
  stop: '实时止损',
  overheat: '杠杆过热',
  manual: '手动平仓',
};

function initKia() {
  document.querySelectorAll('#kiaAccounts button').forEach(
    b =>
      (b.onclick = () => {
        if (kia.account === b.dataset.account) return;
        kia.account = b.dataset.account;
        kia.openTrade = null;
        document.querySelectorAll('#kiaAccounts button').forEach(x => x.classList.toggle('active', x === b));
        $('kiaStatus').textContent = '正在读取…';
        loadKia();
      }),
  );
  document.querySelectorAll('#kiaTabs button').forEach(
    b =>
      (b.onclick = () => {
        kia.tab = b.dataset.tab;
        if (kia.data) renderKiaLog();
      }),
  );
  $('kiaEquity').addEventListener('mousemove', kiaHover);
  $('kiaEquity').addEventListener('mouseleave', kiaLeave);
  addEventListener('resize', () => kia.data && drawKiaEquity());
  loadKia();
  setInterval(loadKia, 60000);
}
