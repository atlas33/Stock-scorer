#!/usr/bin/env node
/* Telegram message when a stock enters the top 10 or its earnings report is near.

Opens index.html in headless Chrome and uses the page's own code for prices, filters and scores, so the
result always follows the page. It sees the page's default settings: settings changed by a viewer stay in
that viewer's browser.

Needs four environment variables: ALPACA_KEY, ALPACA_SECRET, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID.
The workflow log is public: never print them, and never print a Telegram address, which contains the token.

Usage: node scripts/notify.js [--status]     --status always sends the current list */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const STATE = path.join(ROOT, 'data/notify-state.json');
const PAGE = 'https://scorer.test/';
const TOP = 10;
const EARN_DAYS = 7;    // days before the report
const QUIET_DAYS = 7;   // a stock that left the top 10 and returns within this time is not news
const DAY = 86400000;

/* ---------- ranking, from the page ---------- */

// The page keeps its functions private. Names used here must exist in index.html; test_notify.js checks that.
const HOOK = 'window.scorerJob={ready:function(){ return !!D.meta.watch; }, prices:fetchLive, error:liveError,' +
  'rows:function(){ return compute().rows.filter(function(r){ return r.pass && !r.capped; }).map(function(r){' +
  ' return {t:r.st.t, sec:r.st.sec||"", score:r.score, live:!!r.st.live}; }); },' +
  'earnings:function(){ return STOCKS.map(function(st){ return {t:st.t, e:st.earn||null, n:earnIn(st)}; }); }};\n';

function pageWithHook() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const at = html.lastIndexOf('})();');
  if (at < 0) throw new Error('index.html: end of the main script not found');
  return html.slice(0, at) + HOOK + html.slice(at);
}

// returns {top:[{t,sec,score,live}], earnings:[{t,e,n}]}; fakeBars(url) replaces Alpaca in the test
async function snapshot(keys, fakeBars) {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(u => fakeBars || u.hostname !== 'data.alpaca.markets', route => {
      const u = new URL(route.request().url());
      const cors = { 'access-control-allow-origin': '*' };
      if (u.hostname === 'data.alpaca.markets') return route.fulfill({ json: fakeBars(u), headers: cors });
      if (u.href === PAGE) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: pageWithHook() });
      // the page reads its data from the main branch on GitHub: give it the files of this checkout
      const file = u.origin + '/' === PAGE ? u.pathname.slice(1)
        : u.hostname === 'raw.githubusercontent.com' ? u.pathname.split('/').slice(4).join('/') : '';
      if (file && !file.includes('..') && fs.existsSync(path.join(ROOT, file))) return route.fulfill({ path: path.join(ROOT, file), headers: cors });
      return route.abort();
    });
    await page.addInitScript(k => {
      localStorage.setItem('hissePuanlayici.api', JSON.stringify({ prov: 'alpaca', key: k.key, sec: k.sec }));
    }, keys);
    await page.goto(PAGE);
    try {
      await page.waitForFunction(() => window.scorerJob && window.scorerJob.ready(), null, { timeout: 20000 });
    } catch (e) {
      throw new Error('The page did not start: ' + (errors[0] || 'company figures were not loaded'));
    }
    const r = await page.evaluate(async () => {
      const j = window.scorerJob;
      try { await j.prices(); } catch (e) { return { error: j.error(e) }; }
      return { rows: j.rows(), earnings: j.earnings() };
    });
    if (r.error) throw new Error(r.error);
    return { top: r.rows.slice(0, TOP), earnings: r.earnings };
  } finally {
    await browser.close();
  }
}

/* ---------- what to say ---------- */

const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const trDate = d => new Date(d + 'T00:00:00Z').toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

function earnLine(x) {
  const when = x.n <= 0 ? 'bugün' : x.n === 1 ? 'yarın' : x.n + ' gün sonra';
  return `• <b>${esc(x.t)}</b>: ${trDate(x.e.d)}, ${when}` + (x.e.est ? ' (tahmini, bir hafta kayabilir)' : ' (şirket açıkladı)');
}

// state: {top:[tickers of the last run], seen:{ticker: last day in the top 10}, earn:{ticker: report before the announced one}}
// returns {text, state}; an empty text means nothing to send
function plan(snap, old, today, status) {
  const first = !old;
  old = old || { top: [], seen: {}, earn: {} };
  const seen = {}, earn = {}, out = [];
  for (const t in old.seen) if (daysBetween(old.seen[t], today) <= QUIET_DAYS) seen[t] = old.seen[t];
  // a stock without a price skips the 200-day filter, so its place in the list is not reliable
  const priced = snap.top.filter(x => x.live);
  const entered = first ? [] : priced.filter(x => !seen[x.t]);
  priced.forEach(x => { seen[x.t] = today; });

  const near = snap.earnings.filter(x => x.e && x.n !== null && x.n >= 0 && x.n <= EARN_DAYS);
  // remember the previous report, not the expected day: estimates move and must not repeat the message
  snap.earnings.forEach(x => { if (x.e && old.earn[x.t] === x.e.last) earn[x.t] = x.e.last; });
  const fresh = near.filter(x => earn[x.t] !== x.e.last);
  fresh.forEach(x => { earn[x.t] = x.e.last; });

  const place = t => snap.top.findIndex(x => x.t === t) + 1;
  const line = x => `${place(x.t)}. <b>${esc(x.t)}</b> · ${Math.round(x.score)} puan` + (x.sec ? ` · ${esc(x.sec)}` : '');
  if (first || status) {
    out.push((first ? '✅ <b>Bildirimler açık.</b> ' : '') + '<b>Güncel ilk 10</b>\n' + (snap.top.map(line).join('\n') || 'Filtrelerden geçen hisse yok.'));
  } else if (entered.length) {
    const left = old.top.filter(t => !place(t));
    out.push('📈 <b>İlk 10\'a girdi</b>\n' + entered.map(line).join('\n') + (left.length ? '\nÇıkan: ' + left.map(esc).join(', ') : ''));
  }
  const show = first || status ? near : fresh;
  if (show.length) out.push('📅 <b>Bilanço yaklaşıyor</b>\n' + show.sort((a, b) => a.n - b.n).map(earnLine).join('\n'));
  if (out.length) out.push('Varsayılan ayarlarla hesaplandı. Yatırım tavsiyesi değildir.\nhttps://atlas33.github.io/stock-scorer/');
  return { text: out.join('\n\n'), state: { top: snap.top.map(x => x.t), seen, earn } };
}

/* ---------- sending ---------- */

async function send(text) {
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }),
    });
  } catch (e) {
    throw new Error('Could not reach Telegram.');   // the original error can contain the address with the token
  }
  if (r.ok) return;
  const why = { 400: 'check TELEGRAM_CHAT_ID and press Start in the bot chat', 401: 'check TELEGRAM_TOKEN', 403: 'the bot is blocked or was never started', 404: 'check TELEGRAM_TOKEN' };
  throw new Error(`Telegram answered HTTP ${r.status}` + (why[r.status] ? ': ' + why[r.status] : ''));
}

async function main() {
  const names = ['ALPACA_KEY', 'ALPACA_SECRET', 'TELEGRAM_TOKEN', 'TELEGRAM_CHAT_ID'];
  const missing = names.filter(n => !(process.env[n] || '').trim());
  if (missing.length) {
    console.log('::notice::Notifications are not set up yet. Missing secrets: ' + missing.join(', '));
    return;
  }
  names.forEach(n => { process.env[n] = process.env[n].trim(); });
  let snap;
  try {
    snap = await snapshot({ key: process.env.ALPACA_KEY, sec: process.env.ALPACA_SECRET });
  } catch (e) {
    await send('⚠️ Bugünkü hisse kontrolü yapılamadı, fiyatlar veya veriler alınamadı. Sonraki iş günü yeniden denenecek.');
    throw e;
  }
  const old = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : null;
  const today = new Date().toISOString().slice(0, 10);
  const p = plan(snap, old, today, process.argv.includes('--status'));
  if (p.text) await send(p.text);
  fs.writeFileSync(STATE, JSON.stringify(p.state, null, 1) + '\n');
  console.log(p.text ? 'Message sent.' : 'Nothing new, no message sent.');
}

module.exports = { snapshot, plan };
if (require.main === module) main().catch(e => { console.error('::error::' + e.message); process.exit(1); });
