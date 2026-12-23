#!/usr/bin/env node
/* Checks notify.js against the current index.html with made-up prices. Needs no key and sends nothing. */
'use strict';
const assert = require('assert');
const { snapshot, plan } = require('./notify.js');

// 290 weekdays of slowly rising prices for every requested symbol
function fakeBars(u) {
  const bars = {}, days = [];
  for (let d = Date.now() - 86400000; days.length < 290; d -= 86400000) {
    const x = new Date(d); if (x.getUTCDay() % 6) days.unshift(x.toISOString().slice(0, 10) + 'T05:00:00Z');
  }
  u.searchParams.get('symbols').split(',').forEach(s => {
    bars[s] = days.map((t, i) => { const c = 100 + i / 10; return { t, o: c, h: c + 1, l: c - 1, c, v: 5e6 }; });
  });
  return { bars, next_page_token: null };
}

(async () => {
  const snap = await snapshot({ key: 'test', sec: 'test' }, fakeBars);
  assert.equal(snap.top.length, 10, 'ten stocks in the list');
  assert(snap.top.every(x => x.live && x.score > 0), 'every stock has a price and a score');
  assert(snap.earnings.filter(x => x.e && x.n !== null).length > 25, 'earnings dates are there');

  const top = 'ABCDEFGHIJ'.split('').map((t, i) => ({ t, sec: 'R&D', score: 90 - i, live: true }));
  const e = (t, n, last, est) => ({ t, n, e: { d: '2027-01-21', last, est } });
  const s1 = { top, earnings: [e('A', 5, '2026-10-20', true), e('B', 8, '2026-10-21', true)] };
  const r1 = plan(s1, null, '2027-01-16');
  assert.match(r1.text, /Bildirimler açık/); assert.match(r1.text, /R&amp;D/);
  assert.match(r1.text, /<b>A<\/b>: 21 Ocak, 5 gün sonra \(tahmini/); assert.doesNotMatch(r1.text, /<b>B<\/b>:/);
  assert.equal(plan(s1, r1.state, '2027-01-17').text, '', 'no change, no message');
  assert.match(plan(s1, r1.state, '2027-01-17', true).text, /Güncel ilk 10/);

  // the estimate moves: no second message; B comes near: one message
  const r2 = plan({ top, earnings: [e('A', 7, '2026-10-20', false), e('B', 1, '2026-10-21', false)] }, r1.state, '2027-01-18');
  assert.match(r2.text, /<b>B<\/b>: 21 Ocak, yarın \(şirket açıkladı\)/); assert.doesNotMatch(r2.text, /<b>A<\/b>|İlk 10/);

  // K replaces J, then J returns within a week (silent) or later (message)
  const s3 = { top: top.slice(0, 9).concat({ t: 'K', sec: '', score: 70, live: true }), earnings: [] };
  const r3 = plan(s3, r1.state, '2027-01-18');
  assert.match(r3.text, /İlk 10'a girdi<\/b>\n10\. <b>K<\/b> · 70 puan\nÇıkan: J/);
  assert.equal(plan({ top, earnings: [] }, r3.state, '2027-01-20').text, '');
  assert.match(plan({ top, earnings: [] }, r3.state, '2027-01-30').text, /<b>J<\/b>/);
  // no price: not announced, and announced once the price is back
  s3.top[9].live = false;
  const r4 = plan(s3, r1.state, '2027-01-18');
  assert.equal(r4.text, '');
  s3.top[9].live = true;
  assert.match(plan(s3, r4.state, '2027-01-19').text, /<b>K<\/b>/);
  console.log('OK. Example of the first message:\n\n' + plan(snap, null, new Date().toISOString().slice(0, 10)).text);
})().catch(err => { console.error(err); process.exit(1); });
