/* Backtest: would this page's score have picked better stocks in the past?
   Company figures come from data/history.json (SEC reports, each with its filing day), prices from
   Alpaca with the viewer's own keys. The page's own scoreStock and rankRows do the scoring, passed in
   by index.html, so filters, criteria and weights are always the ones on the page. */
window.initBacktest = function(P){
'use strict';
var STORE='hissePuanlayici.backtest', RANGE_STORE='hissePuanlayici.backtestRange', MIN_MONTHS=12, SURE_MONTHS=36, FIRST='2017-01', SPLIT='2020-12', COST=0.001, MIN_GROUP=25;
var COL={pick:'#199e70', spy:'#3987e5', pool:'#c98500'};
var NAMES={pick:'Your top stocks', spy:'S&P 500 (SPY)', pool:'All stocks that pass the filters'};
var esc=P.esc;
function $(i){ return document.getElementById(i); }
function fail(msg){ var e=new Error(msg); e.kind='text'; return e; }
function avg(a){ return a.reduce(function(x,y){ return x+y; },0)/a.length; }

/* ---------- months ---------- */
function addM(m,n){ var k=(+m.slice(0,4))*12+(+m.slice(5,7))-1+n; return Math.floor(k/12)+'-'+('0'+(k%12+1)).slice(-2); }
function lastDay(m){ return new Date(Date.UTC(+m.slice(0,4), +m.slice(5,7), 0)); }
// Reports filed in the last days of a month wait for the next one, so nothing is used before it was public
function cutoff(m){ return new Date(lastDay(m)-4*864e5).toISOString().slice(0,10); }

/* ---------- prices: monthly bars ---------- */
function wait(ms){ return new Promise(function(r){ setTimeout(r,ms); }); }
function fetchBars(keys, syms, adj, asof, end, out){
  var dropped={};
  function page(token, tries){
    var list=syms.filter(function(s){ return !dropped[s]; });
    if(!list.length) return Promise.resolve();
    var url='https://data.alpaca.markets/v2/stocks/bars?symbols='+encodeURIComponent(list.join(','))+'&timeframe=1Month&start=2016-01-01&end='+encodeURIComponent(end)+
      '&limit=10000&feed=sip&adjustment='+adj+(asof?'&asof='+asof:'')+(token?'&page_token='+encodeURIComponent(token):'');
    return fetch(url,{headers:{'APCA-API-KEY-ID':keys.key,'APCA-API-SECRET-KEY':keys.sec}}).then(P.readResp).then(function(x){
      if(x.status===429 && tries<6) return wait(15000).then(function(){ return page(token,tries+1); });
      if(x.status===400 && tries<30){
        // one malformed ticker makes Alpaca refuse the whole group: leave it out and ask again
        var m=/invalid symbol:?\s*"?([A-Z.\/-]+)/i.exec(x.t||'');
        if(m && list.indexOf(m[1].toUpperCase())>=0){ dropped[m[1].toUpperCase()]=1; return page(null,tries+1); }
      }
      if(!x.ok){ var e=new Error('http'); e.kind='http'; e.status=x.status; e.body=x.t; throw e; }
      var b=(x.j&&x.j.bars)||{};
      for(var s in b){ var o=out[s]=out[s]||{}; b[s].forEach(function(r){ o[r.t.slice(0,7)]= adj==='split' ? [r.c,r.v] : r.c; }); }
      return x.j && x.j.next_page_token ? page(x.j.next_page_token,0) : undefined;
    });
  }
  return page(null,0);
}
// a.px = {split:{month:[close,volume]}, raw:{month:close}, all:{month:close}} for every company, plus SPY
function loadPrices(H, say){
  var keys=P.alpacaKeys(), end=new Date(Date.now()-16*60000).toISOString(), jobs=[], groups={};
  var live=H.stocks.filter(function(c){ return !c.last; });
  for(var i=0;i<live.length;i+=150) jobs.push({asof:null, list:live.slice(i,i+150)});
  // A ticker is often reused after a company disappears, so ask who owned it when the last report was filed
  H.stocks.forEach(function(c){ if(c.last){ var k=c.last.slice(0,7); (groups[k]=groups[k]||[]).push(c); } });
  Object.keys(groups).sort().forEach(function(k){
    var seen={}, list=groups[k].filter(function(c){ return seen[c.t]?false:(seen[c.t]=1); });
    jobs.push({asof:list.reduce(function(m,c){ return c.last<m?c.last:m; },'9999'), list:list});
  });
  var spy={}, done=0;
  function one(j){
    var acc={split:{},raw:{},all:{}}, syms=j.list.map(function(c){ return c.t; });
    return Promise.all(['split','raw','all'].map(function(a){ return fetchBars(keys, syms, a, j.asof, end, acc[a]); })).then(function(){
      j.list.forEach(function(c){ if(acc.split[c.t]&&acc.all[c.t]) c.px={split:acc.split[c.t], raw:acc.raw[c.t]||{}, all:acc.all[c.t]}; });
      say('Getting prices since 2016: '+Math.round(++done/jobs.length*100)+'%');
    });
  }
  var q=jobs.slice();
  function worker(){ var j=q.shift(); return j ? one(j).then(worker) : Promise.resolve(); }
  say('Getting prices since 2016…');
  return Promise.all(['split','all'].map(function(a){ var o={}; return fetchBars(keys,['SPY'],a,null,end,o).then(function(){ spy[a]=o.SPY; }); })).then(function(){
    if(!spy.split || !spy.all) throw fail('Alpaca returned no price history for SPY.');
    return Promise.all([worker(),worker()]);
  }).then(function(){ return spy; });
}

/* ---------- one company on one date ---------- */
// How many of today's shares one reported share became. Raw next to split-adjusted prices shows it.
function splitFactors(c, F){
  function f(m){ var r=c.px.raw[m], s=c.px.split[m]; return r&&s ? r/s[0] : null; }
  var months=Object.keys(c.px.split).sort(), prev=null;
  c.s.forEach(function(r){
    if(r.length<2) return;
    var m=r[0].slice(0,7), now=f(m), was=f(addM(m,-1));
    if(now===null){ var after=months.filter(function(x){ return x>m; })[0]; now= after?f(after):(months.length?f(months[months.length-1]):1); }
    r.k=now||1;
    // split in the filing month: the jump in the share count tells whether the report already includes it
    if(was && now && Math.abs(was/now-1)>0.02){
      var k=was/now, jump=prev ? Math.abs(Math.log(r[F.sh]/prev[F.sh])) : 0;
      r.k = jump>Math.abs(Math.log(k))/2 ? now : was;
    }
    prev=r;
  });
}
// a ticker read from a file name is trusted only if price × shares agrees with the public float in the company's report
function tickerFits(c, F){
  var ok=0, bad=0;
  c.fl.forEach(function(x){
    var bar=c.px.split[x[0].slice(0,7)], r=null;
    c.s.forEach(function(s){ if(s.length>1 && Math.abs(Date.parse(s[0])-Date.parse(x[0]))<200*864e5 && (!r || Math.abs(Date.parse(s[0])-Date.parse(x[0]))<Math.abs(Date.parse(r[0])-Date.parse(x[0])))) r=s; });
    if(!bar || !r) return;
    var q=x[1]/(bar[0]*r[F.sh]*r.k); if(q>0.15 && q<1.6) ok++; else bad++;
  });
  return ok>0 && ok>=bad;
}
function momentum(px, m, n){ var a=px[m], b=px[addM(m,-n)]; return a&&b ? (a[0]/b[0]-1)*100 : null; }
function stockAt(c, m, F, fields, spy){
  var bar=c.px.split[m]; if(!bar) return null;
  var cut=cutoff(m), r=null;
  for(var i=0;i<c.s.length;i++){ if(c.s[i][0]>cut) break; r=c.s[i]; }
  if(!r || r.length<2 || Date.parse(cut)-Date.parse(r[F.end])>200*864e5) return null;
  var u={t:c.t, n:c.n, sec:c.sec}; fields.forEach(function(k,j){ u[k]=r[j]; });
  var st=P.fromSec(u, bar[0], null, r.k);
  st.date=null;                    // the page's data-age filter compares with today, which means nothing here
  st.vol30=bar[1]/21;
  var sum=0, n=0; for(var j=0;j<10;j++){ var b=c.px.split[addM(m,-j)]; if(b){ sum+=b[0]; n++; } }
  st.sma200= n===10 ? sum/10 : null;
  var e=[6,12].map(function(k){ var a=momentum(c.px.split,m,k), s=momentum(spy.split,m,k); return a===null||s===null?null:a-s; });
  st.rs= e[0]!==null&&e[1]!==null ? (e[0]+e[1])/2 : e[0];
  st.filed=r[0];
  return st;
}

/* ---------- the test ---------- */
function run(H, spy, say){
  var F={}; H.fields.forEach(function(k,i){ F[k]=i; });
  var gone=H.stocks.filter(function(c){ return c.last; }), noPrice=0, misfit=0;
  var list=H.stocks.filter(function(c){
    if(!c.px){ if(c.last) noPrice++; return false; }
    splitFactors(c,F);
    if(c.last && !tickerFits(c,F)){ misfit++; return false; }
    return true;
  });
  var nowM=new Date().toISOString().slice(0,7), end=addM(nowM,-1), months=[], m;
  if(H.asof.slice(0,7)<end) end=H.asof.slice(0,7);     // after the file's last update there are no reports to score with
  for(m=FIRST;m<end;m=addM(m,1)) if(spy.all[m]&&spy.all[addM(m,1)]) months.push(m);
  if(months.length<24) throw fail('Not enough price history for a test.');
  var S=P.settings(), out=[], held={}, crit={}, seenGone={}, picks=null;
  function step(i){
    if(i>=months.length) return Promise.resolve();
    var m=months[i], nx=addM(m,1), best={};
    list.forEach(function(c){
      var st=stockAt(c,m,F,H.fields,spy); if(!st) return;
      // a price series that ends means the stock left the market: the last price is kept as cash for that month
      var a=c.px.all[m], b=c.px.all[nx]; if(!a) return;
      st.next= b ? b/a-1 : 0; st.gone=!!c.last;
      if(!best[c.t] || best[c.t].filed<st.filed) best[c.t]=st;     // two filers can share one ticker
    });
    var rows=Object.keys(best).map(function(t){ return P.scoreStock(best[t]); }).filter(function(r){ return r.pass && r.score!==null; });
    rows.forEach(function(r){ if(r.st.gone) seenGone[r.st.t+r.st.name]=1; });
    var rk=P.rankRows(rows), top=rk.filter(function(r){ return !r.capped; }).slice(0,S.posN);
    var o={m:nx, n:rk.length, spy:spy.all[nx]/spy.all[m]-1, k:top.length};
    // equal parts, rebalanced every month; what drifted or changed is traded at COST per side
    var w={}, traded=0; top.forEach(function(r){ w[r.st.t]=1/top.length; });
    for(var t in w) traded+=Math.abs(w[t]-(held[t]||0)); for(t in held) if(!w[t]) traded+=held[t];
    o.turn=traded/2;
    o.pick=top.length ? avg(top.map(function(r){ return r.st.next; }))-traded*COST : 0;
    held={}; top.forEach(function(r){ held[r.st.t]=(1/top.length)*(1+r.st.next)/(1+o.pick); });
    o.pool=rk.length ? avg(rk.map(function(r){ return r.st.next; })) : 0;
    if(rk.length>=MIN_GROUP){
      var s=rk.slice().sort(function(a,b){ return b.score-a.score; }), n=s.length;
      o.q=[0,1,2,3,4].map(function(g){ return avg(s.slice(Math.round(g*n/5),Math.round((g+1)*n/5)).map(function(r){ return r.st.next; })); });
      rk[0].parts.forEach(function(p,j){
        if(!p.s.on || p.s.w<=0) return;
        var v=rk.filter(function(r){ return r.parts[j].v!==null && r.parts[j].v!==undefined; }), g=p.s.dir==='lt'?1:-1;
        if(v.length<MIN_GROUP) return;
        v.sort(function(a,b){ return g*(a.parts[j].v-b.parts[j].v); });
        var h=Math.round(v.length/5), mean=function(a){ return avg(a.map(function(r){ return r.st.next; })); };
        (crit[p.def.k]=crit[p.def.k]||{n:p.def.n,d:[],m:[]}).d.push(mean(v.slice(0,h))-mean(v.slice(-h)));
        crit[p.def.k].m.push(nx);
      });
    }
    out.push(o);
    picks=top.map(function(r){ return r.st.t; });
    if(i%6===5){ say('Scoring '+m+'…'); return wait(0).then(function(){ return step(i+1); }); }
    return step(i+1);
  }
  return step(0).then(function(){
    if(!out.some(function(o){ return o.k; })) throw fail('No stock passed your filters in any month, so there is nothing to test.');
    var on=S.crits.filter(function(c){ return c.on&&c.w>0; }), tot=on.reduce(function(a,c){ return a+c.w; },0), miss=on.filter(function(c){ return !crit[c.k]; });
    return {v:1, at:Date.now(), asof:H.asof, posN:S.posN, secMax:S.secMax, start:months[0], rows:out, crit:crit, last:picks,
      missW:tot?miss.reduce(function(a,c){ return a+c.w; },0)/tot:0, miss:miss.map(function(c){ return P.critName(c.k); }),
      gone:gone.length-noPrice-misfit, noPrice:noPrice, misfit:misfit, unknown:(H.count&&H.count['gone, ticker unknown'])||0, goneSeen:Object.keys(seenGone).length};
  });
}

/* ---------- date range ---------- */
// The whole test is stored month by month, so another range is only a different cut of it: no new download.
var range={p:'all'};
try{ var r0=JSON.parse(localStorage.getItem(RANGE_STORE)); if(r0 && /^(all|12|36|60|own)$/.test(r0.p)) range=r0; }catch(e){}
function allMonths(){
  if(cur) return cur.rows.map(function(o){ return o.m; });
  var a=[], end=addM(new Date().toISOString().slice(0,7),-1); for(var m=addM(FIRST,1);m<=end;m=addM(m,1)) a.push(m); return a;
}
// first and last month of the chosen range, inside the months that exist
function limits(ms){
  var last=ms[ms.length-1], n=+range.p;
  if(n) return {from:ms[Math.max(0,ms.length-n)], to:last};
  if(range.p==='all') return {from:ms[0], to:last};
  return {from: range.from>ms[0] ? range.from : ms[0], to: range.to && range.to<last ? range.to : last};
}
function cut(R){
  var l=limits(R.rows.map(function(o){ return o.m; })), V={}, k;
  function inside(m){ return m>=l.from && m<=l.to; }
  for(k in R) V[k]=R[k];
  V.rows=R.rows.filter(function(o){ return inside(o.m); });
  V.whole=V.rows.length===R.rows.length;
  V.atEnd=l.to===R.rows[R.rows.length-1].m;
  V.start=addM(l.from,-1); V.crit={};
  var qm=R.rows.filter(function(o){ return o.q; }).map(function(o){ return o.m; });
  for(k in R.crit){
    // results saved before ranges existed have no months here: they match the months with score groups when the counts agree
    var c=R.crit[k], ms=c.m || (c.d.length===qm.length ? qm : null);
    if(!ms && !V.whole) continue;
    var d=ms ? c.d.filter(function(x,i){ return inside(ms[i]); }) : c.d;
    if(d.length) V.crit[k]={n:c.n, d:d};
  }
  return V;
}
function drawRange(){
  var ms=allMonths(), l=limits(ms);
  document.querySelectorAll('#btRange button').forEach(function(b){ b.setAttribute('aria-pressed', String(b.dataset.p===range.p)); });
  [['btFrom',l.from],['btTo',l.to]].forEach(function(x){ $(x[0]).innerHTML=ms.map(function(m){ return '<option'+(m===x[1]?' selected':'')+'>'+m+'</option>'; }).join(''); });
}
function setRange(r){
  range=r; try{ localStorage.setItem(RANGE_STORE,JSON.stringify(r)); }catch(e){}
  drawRange(); if(cur) render(cur);
}

/* ---------- summary numbers ---------- */
function stats(rows, k){
  var g=1, peak=1, dd=0;
  rows.forEach(function(o){ g*=1+o[k]; peak=Math.max(peak,g); dd=Math.min(dd,g/peak-1); });
  return {total:g-1, year:Math.pow(g,12/rows.length)-1, dd:dd};
}
function tstat(a){ if(a.length<3) return 0; var m=avg(a), s=Math.sqrt(a.reduce(function(x,y){ return x+(y-m)*(y-m); },0)/(a.length-1)); return s>0?m/s*Math.sqrt(a.length):0; }
function judge(R){
  var f=function(a,b){ return tstat(R.rows.map(function(o){ return o[a]-o[b]; })); };
  var q=R.rows.filter(function(o){ return o.q; }).map(function(o){ return o.q[0]-o.q[4]; });
  var halves=[R.rows.filter(function(o){ return o.m<=SPLIT; }), R.rows.filter(function(o){ return o.m>SPLIT; })].filter(function(r){ return r.length>=MIN_MONTHS; });
  var two=halves.length===2, both=halves.every(function(r){ return stats(r,'pick').year>stats(r,'pool').year; }), tq=q.length?tstat(q):0, tp=f('pick','pool');
  var ts=f('pick','spy'), t, c;
  if(tp>=2 && both && tq>0 && R.rows.length>=SURE_MONTHS){ c='on'; t='The score helped: your top stocks beat the other stocks that pass the filters, '+(two?'in both halves, ':'')+'by more than luck usually explains.'; }
  else if(tp<0 || stats(R.rows,'pick').year<stats(R.rows,'pool').year){ c='off'; t='The score showed no benefit: your top stocks did '+(tp<=-2?'clearly':'a little')+' worse than the average stock that passes the filters.'; }
  else { c='mid'; t='No clear proof: your top stocks did better than the average stock that passes the filters, but '+(R.rows.length<SURE_MONTHS?'this range is too short to rule out luck.':both?'the difference is small enough to be luck.':'not in both halves of the test.'); }
  return {c:c, t:t, tp:tp, ts:ts, tq:tq, q:q.length?q.filter(function(x){ return x>0; }).length/q.length:null};
}

/* ---------- drawing ---------- */
function pc(v,d){ return (v>=0?'+':'−')+Math.abs(v*100).toFixed(d===undefined?1:d)+'%'; }
function cell(v){ return '<td class="'+(v>=0?'up':'down')+'">'+pc(v)+'</td>'; }
function chart(R){
  var wide=window.innerWidth>620, W=wide?760:360, H=wide?280:230, L=34, B=24, T=10, r=8, K=['pick','spy','pool'], n=R.rows.length, ser={}, max=1, min=1, short=n<=40;
  K.forEach(function(k){ var g=1; ser[k]=[1].concat(R.rows.map(function(o){ g*=1+o[k]; max=Math.max(max,g); min=Math.min(min,g); return g; })); });
  var lo=Math.log(min*0.95), hi=Math.log(max*1.05);
  function X(i){ return L+(W-L-r)*i/n; } function Y(v){ return T+(H-T-B)*(1-(Math.log(v)-lo)/(hi-lo)); }
  var s='', ticks=(max/min<1.5?[0.7,0.8,0.9,1,1.1,1.2,1.3,1.4]:max/min<3?[0.4,0.6,0.8,1,1.2,1.5,2,2.5]:[0.25,0.5,1,2,4,8,16,32,64]).filter(function(v){ return Math.log(v)>=lo&&Math.log(v)<=hi; });
  ticks.forEach(function(v){ s+='<line x1="'+L+'" x2="'+(W-r)+'" y1="'+Y(v)+'" y2="'+Y(v)+'" stroke="#253041"/><text x="'+(L-6)+'" y="'+(Y(v)+4)+'" text-anchor="end">$'+v+'</text>'; });
  R.rows.forEach(function(o,i){ var mo=o.m.slice(5);
    if(short ? (mo==='01'||mo==='07') && i>0 && i<n-1 : mo==='01' && (wide || n<=72 || +o.m.slice(0,4)%2===0)) s+='<text x="'+X(i)+'" y="'+(H-6)+'" text-anchor="middle">'+(short?o.m:o.m.slice(0,4))+'</text>'; });
  ['pool','spy','pick'].forEach(function(k){ s+='<path fill="none" stroke="'+COL[k]+'" stroke-width="2" stroke-linejoin="round" d="M'+ser[k].map(function(v,i){ return X(i).toFixed(1)+' '+Y(v).toFixed(1); }).join('L')+'"/>'; });
  s+='<line class="btx" y1="'+T+'" y2="'+(H-B)+'" stroke="#8b98a9" visibility="hidden"/>';
  var box=document.createElement('div'); box.className='btchart';
  box.innerHTML='<div class="btleg">'+K.map(function(k){ return '<span><i style="background:'+COL[k]+'"></i>'+esc(NAMES[k])+' <b></b></span>'; }).join('')+'<span class="btday"></span></div>'+
    '<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Growth of 1 dollar since '+R.start+'. The table below has the numbers.">'+s+'</svg>';
  var svg=box.querySelector('svg'), ln=box.querySelector('.btx'), bs=box.querySelectorAll('.btleg b'), day=box.querySelector('.btday');
  function show(i, line){
    K.forEach(function(k,j){ bs[j].textContent='$'+ser[k][i].toFixed(2); }); day.textContent=i?R.rows[i-1].m:R.start;
    ln.setAttribute('visibility',line?'visible':'hidden'); ln.setAttribute('x1',X(i)); ln.setAttribute('x2',X(i));
  }
  function move(e){ var b=svg.getBoundingClientRect(), x=(e.clientX-b.left)/b.width*W; show(Math.max(0,Math.min(n,Math.round((x-L)/(W-L-r)*n))),true); }
  svg.addEventListener('pointermove',move); svg.addEventListener('pointerdown',move); svg.addEventListener('pointerleave',function(){ show(n,false); });
  show(n,false);
  return box;
}
function table(head, rows){ return '<div class="tblwrap"><table class="mini"><thead><tr>'+head.map(function(h){ return '<th>'+h+'</th>'; }).join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table></div>'; }
function render(full){
  var R=cut(full);
  if(R.rows.length<MIN_MONTHS){
    $('btTag').className='mood'; $('btTag').textContent='range too short'; $('btCopy').style.display='none';
    $('btBox').innerHTML='<p class="btv">Choose at least '+MIN_MONTHS+' months.</p><div class="note">The end must be after the start. A few months say nothing about a score.</div>'; return;
  }
  var j=judge(R), box=$('btBox'), last=R.rows[R.rows.length-1].m, yrs={}, a=stats(R.rows,'pick'), b=stats(R.rows,'spy'), c=stats(R.rows,'pool');
  $('btTag').className='mood '+j.c; $('btTag').textContent={on:'HELPED',mid:'NO PROOF',off:'NO BENEFIT'}[j.c];
  R.rows.forEach(function(o){ (yrs[o.m.slice(0,4)]=yrs[o.m.slice(0,4)]||[]).push(o); });
  function row(n, r){ var p=stats(r,'pick'), s=stats(r,'spy'), q=stats(r,'pool'); return '<tr><td>'+n+'</td>'+cell(p.total)+cell(s.total)+cell(q.total)+'</tr>'; }
  function yrow(n, r){ if(r.length<MIN_MONTHS) return ''; var p=stats(r,'pick'), s=stats(r,'spy'), q=stats(r,'pool'); return '<tr><td><b>'+n+'</b></td>'+cell(p.year)+cell(s.year)+cell(q.year)+'</tr>'; }
  var e=R.rows.filter(function(o){ return o.m<=SPLIT; }), l=R.rows.filter(function(o){ return o.m>SPLIT; }), withQ=R.rows.filter(function(o){ return o.q; });
  box.innerHTML='<p class="btv">'+esc(j.t)+'</p><div class="note">'+(j.ts>=2?'They also beat the S&amp;P 500 by more than luck usually explains.':a.year>b.year?'They earned more than the S&amp;P 500, but the difference can be luck.':'They earned less than the S&amp;P 500.')+
    ' Top '+R.posN+' stocks in equal parts, renewed every month, '+R.rows[0].m+' to '+last+', dividends included, 0.1% cost per trade for your top stocks.</div>';
  if(!R.whole) box.insertAdjacentHTML('beforeend','<div class="note">You are looking at part of the test. '+(R.rows.length<SURE_MONTHS?'Short ranges depend a lot on luck. ':'')+'Judge the score by “All”.</div>');
  box.appendChild(chart(R));
  var d=document.createElement('div');
  var h='<h3>Return per year</h3>'+table(['Period','Your top','S&amp;P 500','All passing'],[yrow(R.whole?'Whole test':'This range',R.rows),e.length&&l.length?yrow('Up to '+SPLIT.slice(0,4),e):'',e.length&&l.length?yrow('Since '+(+SPLIT.slice(0,4)+1),l):'',
      '<tr><td>Worst fall from a peak</td>'+cell(a.dd)+cell(b.dd)+cell(c.dd)+'</tr>'].concat(Object.keys(yrs).map(function(y){ return row(y+(yrs[y].length<12?' ('+yrs[y].length+' mo)':''),yrs[y]); })));
  if(withQ.length){
    h+='<h3>Did a higher score mean a higher return?</h3>'+table(['Score group','Return per year'],['Best fifth','Second','Middle','Fourth','Worst fifth'].map(function(n,i){ return '<tr><td>'+n+'</td>'+cell(stats(withQ.map(function(o){ return {x:o.q[i]}; }),'x').year)+'</tr>'; }))+
      '<div class="note">All stocks that pass the filters, split into five equal groups every month. If the score works, returns fall from top to bottom. The best fifth beat the worst fifth in '+Math.round(j.q*100)+'% of months.</div>';
    h+='<h3>Which criteria helped?</h3>'+table(['Criterion','Best − worst','Sure?'],Object.keys(R.crit).map(function(k){ var x=R.crit[k], y=avg(x.d)*12, t=tstat(x.d); return [y,'<tr><td>'+esc(x.n)+'</td>'+cell(y)+'<td>'+(Math.abs(t)>=2?'likely real':'can be luck')+'</td></tr>']; }).sort(function(p,q){ return q[0]-p[0]; }).map(function(x){ return x[1]; }))+
      '<div class="note">Best − worst = return per year of the best fifth on that criterion minus the worst fifth. Do not tune the weights until this test looks good: that fits the past, not the future. If you change them, check that both halves improve.</div>';
  }
  h+='<details class="note" style="margin-top:10px"><summary>What this test cannot see</summary><ul>'+
    (R.miss.length?'<li><b>'+Math.round(R.missW*100)+'% of your score weight was not tested</b> ('+esc(R.miss.join(', '))+'). Past analyst estimates are not free, so their weight goes to the other criteria.</li>':'')+
    '<li>Companies that left the market: '+R.gone+' are included. '+(R.noPrice+R.misfit+R.unknown)+' are missing ('+R.unknown+' without a known ticker, '+R.noPrice+' without prices, '+R.misfit+' whose price did not match their reports). Missing failures make past results look better than they were.</li>'+
    '<li>A stock that stops trading keeps its last price. Losses after a delisting are not counted.</li>'+
    '<li>Free prices start in 2016, and the market mostly rose since then. Another period could look different.</li>'+
    '<li>Banks, insurers, REITs and foreign companies without 10-Q reports are not covered. Some other companies are missing in some years because their SEC data is incomplete.</li>'+
    '<li>The 200-day average is estimated from month-end prices. Your stop loss, minimum score and market mood are not used.</li>'+
    '<li>Taxes are not included. Past results do not promise future results.</li></ul></details>';
  d.innerHTML=h; box.appendChild(d);
  $('btCopy').style.display='';
  if(R.set!==P.settingsKey()) setTimeout(function(){ if(!busy) P.setMsg('btMsg','Settings changed since this test ('+new Date(R.at).toLocaleDateString()+'). Run it again to test the new ones.','bad'); },0);
}
function asText(full){
  var R=cut(full);
  var j=judge(R), f=function(n,r){ return r.length ? n+': top '+pc(stats(r,'pick').year)+' | SPY '+pc(stats(r,'spy').year)+' | all passing '+pc(stats(r,'pool').year)+' per year' : ''; };
  var w=R.rows.filter(function(o){ return o.q; });
  return ['Stock Scorer backtest, '+R.rows[0].m+' to '+R.rows[R.rows.length-1].m+', top '+R.posN+', max per sector '+R.secMax, j.t, f(R.whole?'Whole':'This range',R.rows), f('Early',R.rows.filter(function(o){ return o.m<=SPLIT; })), f('Late',R.rows.filter(function(o){ return o.m>SPLIT; })),
    'Worst fall: top '+pc(stats(R.rows,'pick').dd)+' | SPY '+pc(stats(R.rows,'spy').dd)+' | all passing '+pc(stats(R.rows,'pool').dd),
    't: top-all '+j.tp.toFixed(2)+', top-SPY '+j.ts.toFixed(2)+', best-worst fifth '+j.tq.toFixed(2),
    w.length?'Fifths, best to worst: '+[0,1,2,3,4].map(function(i){ return pc(stats(w.map(function(o){ return {x:o.q[i]}; }),'x').year); }).join(', '):'',
    'Criteria: '+Object.keys(R.crit).map(function(k){ return k+' '+pc(avg(R.crit[k].d)*12)+' (t '+tstat(R.crit[k].d).toFixed(1)+')'; }).join(', '),
    'Not tested: '+Math.round(R.missW*100)+'% of weight ('+R.miss.join(', ')+')',
    'Stocks passing per month: '+Math.min.apply(null,R.rows.map(function(o){ return o.n; }))+' to '+Math.max.apply(null,R.rows.map(function(o){ return o.n; }))+', monthly turnover '+Math.round(avg(R.rows.map(function(o){ return o.turn; }))*100)+'%',
    'Gone companies: '+R.gone+' priced ('+R.goneSeen+' passed the filters at some time), '+R.noPrice+' no price, '+R.misfit+' mismatch, '+R.unknown+' no ticker',
    'By year: '+Object.keys(R.rows.reduce(function(y,o){ y[o.m.slice(0,4)]=1; return y; },{})).map(function(y){ var r=R.rows.filter(function(o){ return o.m.slice(0,4)===y; }); return y+' '+pc(stats(r,'pick').total)+'/'+pc(stats(r,'spy').total)+'/'+pc(stats(r,'pool').total); }).join(', '),
    R.atEnd?'Last picks: '+(R.last||[]).join(', '):''].filter(Boolean).join('\n');
}

/* ---------- buttons ---------- */
var busy=false, cur=null;
try{ cur=JSON.parse(localStorage.getItem(STORE)); if(cur && cur.v===1){ drawRange(); render(cur); } else cur=null; }catch(e){ cur=null; $('btBox').innerHTML=''; }
drawRange();
document.querySelectorAll('#btRange button').forEach(function(b){ b.onclick=function(){ setRange({p:b.dataset.p}); }; });
$('btFrom').onchange=$('btTo').onchange=function(){ setRange({p:'own', from:$('btFrom').value, to:$('btTo').value}); };
$('btBtn').onclick=function(){
  if(busy) return; busy=true; var b=this; b.disabled=true;
  function say(t){ P.setMsg('btMsg',t); }
  function done(t,c){ busy=false; b.disabled=false; P.setMsg('btMsg',t,c); }
  var key=P.settingsKey(), H;
  Promise.resolve().then(function(){
    P.alpacaKeys(); say('Loading ten years of company reports…');
    var load=function(u){ return fetch(u,{cache:'no-cache'}).then(function(r){ if(!r.ok) throw 0; return r.json(); }); };
    // same order as Scout: the workflow updates the repository, not GitHub Pages
    return load('https://raw.githubusercontent.com/atlas33/Stock-scorer/main/data/history.json').catch(function(){ return load('data/history.json'); }).catch(function(){ throw fail('The report history could not be loaded. The test works on the GitHub Pages copy: atlas33.github.io/Stock-scorer'); });
  }).then(function(j){ H=j; return loadPrices(H,say); }).then(function(spy){ say('Scoring…'); return run(H,spy,say); }).then(function(R){
    R.set=key; cur=R; try{ localStorage.setItem(STORE,JSON.stringify(R)); }catch(e){}
    done('Test finished.','ok'); drawRange(); render(R);
  }).catch(function(e){ done(P.liveError(e||{}),'bad'); });
};
$('btCopy').onclick=function(){
  if(!cur) return;
  function no(){ P.setMsg('btMsg','This browser did not allow copying.','bad'); }
  try{ navigator.clipboard.writeText(asText(cur)).then(function(){ P.setMsg('btMsg','Copied to clipboard.','ok'); }, no); }catch(e){ no(); }
};
};
