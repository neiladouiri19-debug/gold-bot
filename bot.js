const fs = require('fs');

function loadEngine() {
  const file = fs.readdirSync('.').find(f => f.toLowerCase().endsWith('.html'));
  if (!file) throw new Error('ملف V7 (html) غير موجود في الـ repo');
  const html = fs.readFileSync(file, 'utf8');
  const sc = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const mark = t => {
    const i = sc.indexOf('/* ==================== ' + t);
    if (i < 0) throw new Error('marker not found: ' + t);
    return i;
  };
  const code = sc.slice(mark('Utility Helpers'), mark('Position Sizing')) +
    sc.slice(mark('Networking & Feed Selection'), mark('Main Refresh')) +
    '\nreturn { parseFinite, normalizeTimestamp, normalizeRows, inferIntervalMinutes, analyzeMarket, getJSON, pickGoldApiPrice, selectBestCandleFeed };';
  return new Function(code)();
}
const E = loadEngine();

const SPREAD = parseFloat(process.env.SPREAD || '0.3');
const STATE = 'last_alert.json';
const COOLDOWN_MS = 45 * 60 * 1000;

function timeBlock(ms) {
  const o = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, weekday: 'short', hour: 'numeric', minute: 'numeric' })
    .formatToParts(new Date(ms)).forEach(x => { o[x.type] = x.value; });
  const t = (Number(o.hour) % 24) * 60 + Number(o.minute), wd = o.weekday;
  if (wd === 'Sat' || (wd === 'Sun' && t < 1110) || (wd === 'Fri' && t >= 990)) return 'weekend';
  if (t >= 1020 && t < 1080) return 'rollover';
  if ((t >= 495 && t < 540) || (t >= 585 && t < 615)) return 'news window';
  if (t < 180 || t >= 960) return 'outside London/NY';
  return '';
}

async function send(text) {
  const r = await fetch('https://api.telegram.org/bot' + process.env.TG_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ chat_id: process.env.TG_CHAT_ID, text })
  });
  if (!r.ok) throw new Error('Telegram HTTP ' + r.status);
}

async function main() {
  if (process.env.TEST === '1') {
    await send('✅ بوت تنبيهات الذهب (محرك V7) يخدم. ستصلك هنا إشارات BUY / SELL.');
    return;
  }
  const now = Date.now();
  const tb = process.env.IGNORE_TIME === '1' ? '' : timeBlock(now);
  if (tb) { console.log('blocked:', tb); return; }

  const U = 'https://xaus.com/api/v1/';
  const s = await Promise.allSettled([
    E.getJSON(U + 'spot?compact=1'),
    E.getJSON(U + 'intraday?symbol=xau&hours=48'),
    E.getJSON(U + 'chart?symbol=xau&range=5d&interval=5m'),
    E.getJSON('https://api.gold-api.com/price/XAU'),
    E.getJSON(U + 'chart?symbol=xau&range=1mo&interval=1h'),
    E.getJSON(U + 'chart?symbol=xau&range=3mo&interval=4h')
  ]);
  const v = i => (s[i].status === 'fulfilled' ? s[i].value : null);
  const spot = v(0), alt = v(3);
  const h1 = E.normalizeRows(v(4)), h4 = E.normalizeRows(v(5));
  const best = E.selectBestCandleFeed([
    { name: 'XAUS Chart 5m', rows: E.normalizeRows(v(2)) },
    { name: 'XAUS Intraday', rows: E.normalizeRows(v(1)) }
  ]);

  const xaPrice = E.parseFinite(spot && spot.spot_usd_oz);
  const xaStamp = E.normalizeTimestamp((spot && (spot.price_as_of || spot.updated_at)) || '');
  const xaAge = E.parseFinite(spot && spot.data_state && spot.data_state.age_seconds != null
    ? spot.data_state.age_seconds : (xaStamp !== null ? (now - xaStamp) / 1000 : NaN));
  const xaFresh = xaPrice > 0 && spot.data_state && spot.data_state.status === 'fresh' && xaAge >= 0 && xaAge < 300 && !spot.stale;
  const altPrice = E.pickGoldApiPrice(alt);
  const altStamp = E.normalizeTimestamp((alt && (alt.updatedAt || alt.updated_at || alt.timestamp || alt.time)) || '');
  const altFresh = altPrice !== null && altStamp !== null && (now - altStamp) / 1000 >= 0 && (now - altStamp) / 1000 < 300;

  if (!best) { console.log('error: not enough candles'); return; }
  const price = xaFresh ? xaPrice : altFresh ? altPrice : xaPrice > 0 ? xaPrice : altPrice;
  if (!(price > 0)) { console.log('error: no price'); return; }
  const lastT = best.rows[best.rows.length - 1].t;
  const candlesFresh = now - lastT >= 0 && now - lastT < 900000;
  if (!((xaFresh || altFresh) && candlesFresh)) { console.log('stale data, skipping'); return; }

  let rows = best.rows.slice();
  const iv = E.inferIntervalMinutes(rows);
  if (iv !== null && iv >= 4 && now < rows[rows.length - 1].t + iv * 60000) rows = rows.slice(0, -1);

  const r = E.analyzeMarket(rows, {
    liveSpot: price, spread: SPREAD, mt5Price: null,
    candlesH1Override: h1, candlesH4Override: h4
  });
  if (r.decision !== 'BUY' && r.decision !== 'SELL') {
    console.log('WAIT:', (r.blockers || []).slice(0, 3).join(' | '));
    return;
  }
  let st = {};
  try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) {}
  if (st.dir === r.decision && now - st.at < COOLDOWN_MS) { console.log('cooldown, skipping'); return; }

  const f = n => (Number.isFinite(n) ? n.toFixed(2) : '—');
  const lines = [
    (r.decision === 'BUY' ? '🟢 ' : '🔴 ') + r.decision + '  (score ' + r.score + '/100)',
    'Entry: ' + f(r.entry), 'SL: ' + f(r.sl),
    'TP1: ' + f(r.tp1) + '  (R:R ' + f(r.rr1) + ')', 'TP2: ' + f(r.tp2), 'TP3: ' + f(r.tp3),
    r.tags.join(' · '), 'Regime: ' + String(r.regime)
  ];
  if (r.warnings && r.warnings.length) lines.push('⚠️ ' + r.warnings.slice(0, 2).join(' | '));
  lines.push('السعر من Spot، قارنه بـ MT5 قبل الدخول. لا تدخل بعد ركض كبير.');
  await send(lines.join('\n'));
  fs.writeFileSync(STATE, JSON.stringify({ dir: r.decision, at: now }));
}

if (require.main === module) {
  main().catch(e => {
    console.log('error:', e.message);
    if (process.env.TEST === '1') process.exit(1);
  });
}
module.exports = { main, E };
