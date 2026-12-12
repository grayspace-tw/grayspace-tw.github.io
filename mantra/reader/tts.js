/* 注音經文 reader — 朗讀 (read aloud) with the browser's speech synthesis (zh-TW voice preferred).
   Text comes from the book data (漢字 only; the 注音 is never spoken). The text is split at punctuation into
   short phrases, one utterance per phrase, spoken one after another by this player:
     pause  = speechSynthesis.cancel() + remember the phrase index (the native pause()/resume() are not used)
     resume = speak that phrase again from its start (sentence-level precision)
   A generation counter makes the onend/onerror of a cancelled utterance a no-op.
   Pronunciation: optional books/<id>.tts.json (tools/gen_tts.py) lists TTS-only substitutions
   {from, to, zy}: where the text equals `from` and its 注音 equals `zy`, the voice is given `to` (a homophone
   with exactly the annotated reading), so it follows the book's 注音. Display text is never changed.
   Tap/click a character: start (idle) or jump (playing/paused) to the phrase that contains it.
   經名: read first (phrase 0, from book.title + book.title_zy, highlighted on the title column) and again after the last sentence (closing 經名, same 注音); the 譯者 line is not read.
   Playback controls live in the top toolbar (the old bottom floating bar is gone, River 2026-11-21).
   Voice: a Taiwan Mandarin voice is chosen automatically for 「預設」 (lang zh-TW / zh_TW / zh-Hant-TW / cmn-TW / cmn-Hant-TW, or a
   known Taiwan voice name). Beside the speed button, 「聲音」 lists zh voices (zh-TW, then zh-HK, zh-CN, other zh) plus 「預設」.
   A chosen voiceURI is remembered (localStorage reader.ttsVoice); if it is missing on load, fall back to 「預設」 silently.
   The list is re-read on voiceschanged and a short poll (Chrome / iOS Safari often load voices late). Changing the voice
   mid-read restarts the current phrase (same as a rate change).
   Quotes/brackets never start a phrase on their own, and are never sent to the voice (River 2026-11-23).
   Rates: 1×／1.25×／1.5×／1.75× (River 2026-12-01). Phrasing is the same at every speed: one utterance per 1×-style phrase (flush at ，。、；：！？ or a verse/space break; quotes do not start a phrase). The 2026-11-23 clause-merge / short-sentence fold is not used (River prefers sentence boundaries over fewer pauses).
   Cap is 48 characters at every speed. When a cap would cut mid-word, the phrase is split after the last ，。、；：！？ (River 2026-12-01, 楞嚴經「嚴淨毘尼」).
   A phrase never spans two sheets, so auto page-turn can follow each utterance; phrases are rebuilt after re-pagination. */
(function(){
'use strict';
var D=document, $=function(i){return D.getElementById(i);};
var api=window.__readerAPI; if(!api) return;
var st=api.st, sc=$('sc');
var SS=window.speechSynthesis, UT=window.SpeechSynthesisUtterance;
var STOP='，。、；：！？', HAN=/[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]/u;
var RATES=[1,1.25,1.5,1.75];   // River 2026-12-01: 1.75× after 1.5× (rate passed as is)
var P={phr:[],u2p:{},idx:0,gen:0,state:'idle',rate:1,voice:null,region:'TW',gender:'F',subs:[],bookId:null,pausedSheet:-1,wd:0,errs:0,marked:[],cur:null,log:[],msgT:0};
try{ var r=parseFloat(localStorage.getItem('reader.ttsRate')); if(RATES.indexOf(r)>=0) P.rate=r; else if(!isNaN(r)) localStorage.setItem('reader.ttsRate','1'); }catch(e){}   // an old saved 2 / 0.75 / 0.5 -> 1×
var RKEY='reader.ttsRegion', GKEY='reader.ttsGender';
try{ var rg=localStorage.getItem(RKEY); if(rg==='TW'||rg==='CN'||rg==='HK') P.region=rg;
     var gg=localStorage.getItem(GKEY); if(gg==='F'||gg==='M') P.gender=gg; }catch(e){}
function log(ev,i,x){ P.log.push({t:Math.round(performance.now()),ev:ev,i:i,gen:P.gen,x:x}); if(P.log.length>3000) P.log.shift(); }

/* ---- 播放語音時螢幕恆亮 (Screen Wake Lock)：朗讀中自動啟用，暫停／停止／讀完自動釋放，不改版面 ---- */
var WL={sent:null,pending:false};
function wlSupported(){ try{ return 'wakeLock' in navigator && !!navigator.wakeLock && typeof navigator.wakeLock.request==='function'; }catch(e){ return false; } }
function wlActive(){ return P.state==='playing'; }   // 句與句之間、自動換頁、等待後續內容載入時 state 仍是 playing → 保持不中斷
function wlHeld(){ return !!(WL.sent && !WL.sent.released); }
function wlAcquire(){
  if(!wlSupported()) return;
  if(D.visibilityState && D.visibilityState!=='visible') return;
  if(wlHeld() || WL.pending) return;
  WL.pending=true;
  var p;
  try{ p=navigator.wakeLock.request('screen'); }catch(e){ WL.pending=false; return; }
  if(!p || !p.then){ WL.pending=false; return; }
  p.then(function(s){
    WL.pending=false;
    if(!s) return;
    if(!wlActive() || (D.visibilityState && D.visibilityState!=='visible') || wlHeld()){ try{ var r=s.release(); if(r&&r.catch) r.catch(function(){}); }catch(e){} return; }
    WL.sent=s;
    try{ s.addEventListener('release',function(){ if(WL.sent===s) WL.sent=null; }); }catch(e){}
  }, function(){ WL.pending=false; });
}
function wlRelease(){ var s=WL.sent; WL.sent=null; if(s && !s.released){ try{ var r=s.release(); if(r&&r.catch) r.catch(function(){}); }catch(e){} } }
function wlSync(){ try{ if(wlActive()) wlAcquire(); else wlRelease(); }catch(e){} }
D.addEventListener('visibilitychange',function(){ try{ if(D.visibilityState==='visible' && wlActive()) wlAcquire(); }catch(e){} });
window.__wl={active:wlActive,held:wlHeld,sync:wlSync};
/* ---- UI ---- */
var tp=$('tp'), pl=$('tpl'), pp=$('tpp'), ps=$('tps'), pr=$('tpr'), pv=$('tpv'), msgEl=$('tmsg');
var VKEY='reader.ttsVoice';
function msg(t,ms){ msgEl.textContent=t; msgEl.hidden=!t; clearTimeout(P.msgT); if(t) P.msgT=setTimeout(function(){ msgEl.hidden=true; },ms||6000); }
function ui(){
  var s=P.state, lab=s==='playing'?['⏸\uFE0E','暫停']:s==='paused'?['▶\uFE0E','繼續']:['▶\uFE0E','朗讀'];
  tp.innerHTML=lab[0]+'<span class="lt2"> '+lab[1]+'</span>'; tp.setAttribute('aria-label',lab[1]+(s==='idle'?'經文':'朗讀')); tp.setAttribute('aria-pressed',s==='playing'?'true':'false');
  if(pp) pp.textContent=lab[0]+' '+lab[1];
  var ctl=$('tctl'); if(ctl) ctl.hidden=(s==='idle');
  if(pl) pl.hidden=true;   // floating bar removed (River 2026-11-21: it covered the text); controls live in #bar
  pr.textContent=P.rate+'×'; pr.setAttribute('aria-label','朗讀速度 '+P.rate+' 倍');
  D.documentElement.classList.toggle('tts-act',s!=='idle');
  voiceMenu();
  wlSync();
}

/* ---- phrases from the book data ---- */
function phraseCap(){ return 48; }   // same 1× cap at every rate (River 2026-12-01)
function unitInfo(u){
  var has=false, last='', space=false;
  (u.cs||[]).forEach(function(x){ var c=x[0]; if(c==='\u3000') space=true; if(c===' '||c==='\u3000') return; last=c; if(STOP.indexOf(c)>=0) has=true; });
  var close=!!last && '」』）》〉】〕'.indexOf(last)>=0;
  return {hasStop:has, last:last, spaceEnd:space&&!has&&!close, quoteOnly:close&&!has, sentEnd: /[。！？]/.test((u.cs||[]).map(function(x){return x[0];}).join('')), clauseEnd:has};
}
function build(){
  P.phr=[]; P.u2p={};
  /* 經名 first (River 2026-11-20「經名 怎麼都沒唸」): one phrase from book.title + book.title_zy (the 注音 is not shown;
     tools/readings.py decides it like the text, tts.json subs cover it). The 譯者 line is not read (River). */
  var b=st.book, tc=b&&b.title?Array.from(b.title):[];
  function titlePhrase(end){ var tz=String(b.title_zy||'').trim().split(/\s+/);
    return {title:true,end:!!end,units:[{i:end?-2:-1,k:tc.length,end:true,cs:tc.map(function(c,q){ return [c,tz.length===tc.length?tz[q]:'-']; }).concat([['。','-']])}]}; }
  if(tc.length) P.phr.push(titlePhrase(false));
  var cap=phraseCap();
  var cur=[], n=0;
  function flush(){ if(cur.length){ var k=P.phr.length; P.phr.push({units:cur}); cur.forEach(function(u){ if(u.i!=null) P.u2p[u.i]=k; }); } cur=[]; n=0; }
  var sheetMap={};
  if(st.pages&&st.layout){
    var per=st.layout.per||1;
    for(var p=0;p<st.pages.length;p++){
      var sh=Math.floor(p/per), cols=st.pages[p].cols||[];
      for(var ci=0;ci<cols.length;ci++){
        var ids=cols[ci].uid||cols[ci].ui||[];
        for(var xi=0;xi<ids.length;xi++) sheetMap[ids[xi]]=sh;
      }
    }
  }
  function unitSheet(u){
    if(!u||u.i==null) return -1;
    if(u.i===-1) return 0;
    if(u.i===-2) return (st.sheets&&st.sheets.length)?st.sheets.length-1:-1;
    return (u.i in sheetMap)?sheetMap[u.i]:-1;
  }
  function capFlush(){
    /* Prefer the last clause/sentence stop so a cap does not cut mid-word (e.g. 嚴|淨毘尼). */
    var j=-1;
    for(var i=0;i<cur.length;i++){
      var inf0=unitInfo(cur[i]);
      if((inf0.hasStop||inf0.sentEnd) && i+1<cur.length) j=i+1;
    }
    if(j>0){ var rest=cur.slice(j); cur=cur.slice(0,j); flush(); cur=rest; n=0; for(var r=0;r<cur.length;r++) n+=cur[r].k; }
    else flush();
  }
  var items=st.items;
  for(var ii=0;ii<items.length;ii++){
    var it=items[ii];
    if(it.t!=='sent'&&it.t!=='head') continue;
    var isHead=it.t==='head';
    if(isHead && cur.length) flush();
    it.units.forEach(function(u){
      if(cur.length){
        var s0=unitSheet(cur[0]), s1=unitSheet(u);
        if(s0>=0 && s1>=0 && s0!==s1) flush();   // never span sheets (auto page-turn)
      }
      if(cur.length && n+u.k>cap) capFlush();
      if(cur.length && n+u.k>cap) flush();
      cur.push(u); n+=u.k;
      var inf=unitInfo(u);
      if(n>=cap){ capFlush(); if(n>=cap) flush(); if(!cur.length) return; }
      if(inf.quoteOnly) return;                 // 」／』／） alone: do not flush (River 2026-11-23)
      if(inf.hasStop||inf.spaceEnd) flush();
    });
    if(isHead){ flush(); continue; }
    if(cur.length && unitInfo(cur[cur.length-1]).quoteOnly) continue; // stitch into the next item
    flush();
  }
  flush();
  if(tc.length && !(st.prog&&!st.prog.complete)){ var last=''; if(P.phr.length&&!P.phr[P.phr.length-1].title) last=spoken(P.phr[P.phr.length-1]).replace(/[。．.\s　]/g,'');
    if(last!==tc.join('')) P.phr.push(titlePhrase(true)); }   // 經末再唸一次經名；原文最後一句已是經名則不重複；未載完的經不先加結尾
}
function allowPinyin(){ return !!(P.voice&&/google/i.test(P.voice.name)); }   // numbered pinyin was only checked with Google voices
var SKIP='「」『』﹁﹂﹃﹄（）()︵︶《》〈〉【】〔〕︽︾︿﹀︻︼︹︺';
function spoken(ph){
  var ch=[], zy=[];
  ph.units.forEach(function(u){ u.cs.forEach(function(x){ var c=x[0], z=x[1];
    if(SKIP.indexOf(c)>=0) return;   // never send quotes or brackets to the voice
    if(z&&z!=='-'){ ch.push(c); zy.push(z); }
    else if(HAN.test(c)){ ch.push(c); zy.push('-'); }
    else if(STOP.indexOf(c)>=0){ ch.push(c); zy.push('-'); }   // keep internal ，。、；：！？ (needed when faster rates merge clauses)
  }); });
  var out=ch.slice(), done=[], text=ch.join('');
  P.subs.forEach(function(s){
    var L=Array.from(s.from).length, j=text.indexOf(s.from);
    var py=!HAN.test(s.to); if(py&&!allowPinyin()) return;
    while(j>=0){ var a=Array.from(text.slice(0,j)).length, ok=true;
      for(var q=a;q<a+L;q++) if(done[q]) ok=false;
      if(ok&&zy.slice(a,a+L).join(' ')===s.zy){ var to=Array.from(s.to);
        for(q=0;q<L;q++){ out[a+q]=(to.length===L&&!py)?to[q]:(q?'':' '+s.to.trim()+' '); done[a+q]=true; } }
      j=text.indexOf(s.from,j+1); }
  });
  return out.join('').replace(/\s+/g,' ').trim();
}
function loadSubs(id){
  P.subs=[]; if(!id) return;
  fetch('books/'+encodeURIComponent(id)+'.tts.json',{cache:'no-cache'}).then(function(r){ return r.ok?r.json():null; }).then(function(j){
    if(!j||!Array.isArray(j.subs)||P.bookId!==id) return;
    P.subs=j.subs.filter(function(s){ return s&&s.from&&s.to&&s.zy; }).sort(function(a,b){ return Array.from(b.from).length-Array.from(a.from).length; });
  }).catch(function(){});   // a book without a map is read as written
}

/* ---- voice ---- */
function norm(l){ return String(l||'').replace(/_/g,'-').toLowerCase(); }
var TWNAME=/臺灣|台灣|taiwan|國語|美佳|mei-?jia|hsiao-?chen|曉臻|hsiao-?yu|曉雨|yun-?jhe|雲哲|hanhan|涵涵|yating|雅婷|zhiwei|志瑋/i,
    CNNAME=/普通[话話]|mainland|china|中国|中國大陸|ting-?ting|婷婷|xiaoxiao|曉曉|晓晓|yunxi|li-?mu|sin-?ji|粤|粵|cantonese|hong ?kong|香港/i;
function isTW(v){ var l=norm(v.lang);
  if(/^(zh|cmn)(-hant)?-tw\b/.test(l)) return true;
  if(/^(zh|cmn)(-hant)?$/.test(l)||l==='') return TWNAME.test(v.name)&&!CNNAME.test(v.name);
  return false; }
function isHK(v){ var l=norm(v.lang), n=v.name||''; return /^(zh|cmn|yue)(-hant)?-(hk|mo)\b/.test(l)||/hk|yue/.test(l)||/香港|粵語|粤語|cantonese/i.test(n); }
function isCN(v){ if(isTW(v)||isHK(v)) return false; var l=norm(v.lang); return /^(zh|cmn)/.test(l)||/普通[话話]|mainland|中國大陸|中国大陆|xiaoxiao|曉曉|晓晓|ting-?ting|婷婷|yunxi/i.test(v.name||''); }
function isZh(v){ return isTW(v)||isCN(v)||isHK(v); }
function langIsZh(v){ return /^zh([-_]|$)/i.test(norm(v.lang)); }
var _mockVoices=null;
function voices(){ if(_mockVoices) return _mockVoices.slice(); try{ return (SS&&SS.getVoices())||[]; }catch(e){ return []; } }
function setVoices(list){ _mockVoices=list?list.slice():null; voicesReady=true; onVoices(); }
function vid(v){ return (v&&(v.voiceURI||v.name))||''; }
function twRank(v){ var n=v.name, pref=[/google/i,/natural|online/i,/premium|enhanced|增強|高音質/i,/美佳|mei-?jia/i,/hsiao|曉|yunjhe|雲哲|hanhan|涵涵|yating|雅婷|zhiwei|志瑋/i];
  for(var k=0;k<pref.length;k++) if(pref[k].test(n)) return k; return pref.length; }
/* Heuristic used only by 「預設」 auto-pick (女／男 filter). Picker labels use the explicit map below and do not guess. */
function voiceGender(v){ var n=v.name||'';
  if(/男|male|\bman\b|yun-?jhe|雲哲|zhiwei|志瑋|yunxi|雲希|yunyang|雲揚|kang-?kang|yunjian|雲健/i.test(n)) return 'M';
  if(/女|female|woman|girl|美佳|mei-?jia|hsiao-?chen|曉臻|hsiao-?yu|曉雨|yating|雅婷|hanhan|涵涵|ting-?ting|婷婷|xiao-?xiao|曉曉|晓晓|huihui|慧慧|google\s*(國語|普通话|普通話|粤語|粵語)/i.test(n)) return 'F';
  return ''; }
/* Built-in name map for 男／女 hints on the picker. Only these (and close official spellings). Unknown names get no hint. */
var GENDER_MAP=[
  {re:/han-?han|涵涵/i, g:'F'},
  {re:/hsiao-?chen|曉臻|晓臻/i, g:'F'},
  {re:/ya-?ting|yating|雅婷/i, g:'F'},
  {re:/zhi-?wei|zhiwei|志瑋|志玮/i, g:'M'},
  {re:/yun-?jhe|yunjhe|雲哲|云哲/i, g:'M'},
  {re:/mei-?jia|meijia|美佳/i, g:'F'},
  {re:/sin-?ji|sinji/i, g:'F'},
  {re:/ting-?ting|tingting|婷婷/i, g:'F'},
  {re:/li-?mu|limu|李牧/i, g:'M'},
  {re:/(^|[^a-z\u00c0-\u024f])han([^a-z\u00c0-\u024f]|$)/i, g:'M'},
  {re:/國語\s*[（(]\s*(臺灣|台灣)/i, g:'F'}
];
function mapGender(v){ var n=v&&v.name||''; for(var i=0;i<GENDER_MAP.length;i++) if(GENDER_MAP[i].re.test(n)) return GENDER_MAP[i].g; return ''; }
function voiceRegion(v){ return isTW(v)?'TW':isHK(v)?'HK':isCN(v)?'CN':''; }
function regionLabel(v){
  var l=norm(v&&v.lang);
  if(/-(tw)\b/.test(l)||isTW(v)) return '台灣';
  if(/-(hk|mo)\b/.test(l)||isHK(v)) return '香港';
  if(/-(cn|hans|sg)\b/.test(l)||isCN(v)) return '中國';
  return '';
}
function byRegion(reg){ return voices().filter(function(v){ return voiceRegion(v)===reg; }).sort(function(a,b){ return twRank(a)-twRank(b); }); }
function regionsAvail(){ return ['TW','CN','HK'].filter(function(r){ return byRegion(r).length; }); }
function gendersAvail(reg){ var vs=byRegion(reg||P.region), g={};
  vs.forEach(function(v){ var x=voiceGender(v); if(x) g[x]=true; });
  return ['F','M'].filter(function(x){ return g[x]; }); }
function zhVoices(){
  var vs=voices().filter(langIsZh);
  vs.sort(function(a,b){
    var ra=voiceRegion(a), rb=voiceRegion(b);
    var oa={TW:0,HK:1,CN:2}[ra]; if(oa==null) oa=3;
    var ob={TW:0,HK:1,CN:2}[rb]; if(ob==null) ob=3;
    if(oa!==ob) return oa-ob;
    var ta=twRank(a), tb=twRank(b); if(ta!==tb) return ta-tb;
    return String(a.name||'').localeCompare(String(b.name||''),'zh');
  });
  return vs;
}
function saved(){ try{ return localStorage.getItem(VKEY)||''; }catch(e){ return ''; } }
var pickedURI=saved()||'';   // empty = 「預設」
var voicesReady=false;       // Chrome / iOS often deliver a partial or empty list first
function pickVoice(){
  var list=zhVoices(), all=voices();
  if(pickedURI){
    var hit=list.filter(function(v){ return vid(v)===pickedURI||v.name===pickedURI; })[0]
      || all.filter(function(v){ return vid(v)===pickedURI||v.name===pickedURI; })[0];
    if(hit) return hit;
    /* Empty or still-arriving list: keep the saved URI and use a temporary auto voice.
       Only after the list is ready and the URI is still missing, fall back to 「預設」 silently. */
    if(all.length && voicesReady){ pickedURI=''; try{ localStorage.removeItem(VKEY); }catch(e){} }
  }
  var rs=regionsAvail(); if(!rs.length){ return list[0]||all.filter(isZh)[0]||undefined; }
  if(rs.indexOf(P.region)<0) P.region=rs[0];
  var vs=byRegion(P.region), gs=gendersAvail(P.region);
  if(gs.length && gs.indexOf(P.gender)<0) P.gender=gs[0];
  var prefer=vs.filter(function(v){ var g=voiceGender(v); return !g||g===P.gender; });
  var pool=prefer.length?prefer:vs;
  return pool[0]||vs[0]||list[0]||null;
}
function speakLang(v){ return v?(isTW(v)?'zh-TW':isHK(v)?'zh-HK':isCN(v)?'zh-CN':String(v.lang).replace(/_/g,'-')):'zh-TW'; }
function shortName(v){ return String(v.name||'').replace(/^Microsoft\s+/,'').replace(/\s*Online\s*\(Natural\)/i,'').replace(/\s*-\s*Chinese.*$/i,'').replace(/\u00a0/g,' ').trim(); }
function voiceLabel(v){
  var parts=[shortName(v)], r=regionLabel(v), g=mapGender(v);
  if(r) parts.push(r);
  if(g) parts.push(g==='M'?'男':'女');
  return parts.join(' ');
}
var LANG_LAB={TW:'臺',CN:'陸',HK:'港'}, LANG_ARIA={TW:'臺灣國語',CN:'大陸普通話',HK:'香港粵語'};
var GEN_LAB={F:'女',M:'男'}, GEN_ARIA={F:'女聲',M:'男聲'};
function applyVoice(restart){
  var v=pickVoice(); P.voice=v||null;
  voiceMenu();
  if(restart&&P.state==='playing'&&v){ log('voice',P.idx,v.name); start(P.idx); }
}
function setVoice(uri){
  if(!uri){ pickedURI=''; try{ localStorage.removeItem(VKEY); }catch(e){} }
  else { pickedURI=String(uri); try{ localStorage.setItem(VKEY,pickedURI); }catch(e){} }
  var v=pickVoice(); P.voice=v||null;
  log('voice',P.idx,v?v.name:'default');
  voiceMenu(); ui();
  if(P.state==='playing'){ var i=P.idx; setTimeout(function(){ if(P.state==='playing'&&P.idx===i) start(i); },0); }
}
function closeVoiceMenu(){
  var m=$('tpvmenu'), b=$('tpvbtn');
  if(m){ m.hidden=true; m.style.position=''; m.style.left=''; m.style.top=''; m.style.right=''; m.style.bottom=''; m.style.maxWidth=''; m.style.maxHeight=''; m.style.width=''; }
  if(b) b.setAttribute('aria-expanded','false');
}
function placeVoiceMenu(){
  var box=$('tpvmenu'), btn=$('tpvbtn'); if(!box||box.hidden||!btn) return;
  var margin=8, vw=window.innerWidth, vh=window.innerHeight;
  box.style.position='fixed'; box.style.right='auto'; box.style.bottom='auto';
  box.style.left='0'; box.style.top='0'; box.style.width='';
  box.style.maxWidth=(vw-2*margin)+'px';
  box.style.maxHeight=Math.min(Math.round(vh*0.6),420,vh-2*margin)+'px';
  var br=box.getBoundingClientRect(), jr=btn.getBoundingClientRect();
  var w=Math.min(br.width, vw-2*margin), h=Math.min(br.height, vh-2*margin);
  var left=jr.left;
  if(left+w>vw-margin) left=vw-margin-w;
  if(left<margin) left=margin;
  var top=jr.bottom+8;
  if(top+h>vh-margin){
    var above=jr.top-margin-8;
    if(above>=h || above>vh-margin-top){ top=jr.top-h-8; if(top<margin){ box.style.maxHeight=Math.max(80,jr.top-margin-8)+'px'; br=box.getBoundingClientRect(); h=Math.min(br.height,jr.top-margin-8); top=jr.top-h-8; if(top<margin) top=margin; } }
    else { box.style.maxHeight=Math.max(80,vh-margin-top)+'px'; }
  }
  box.style.left=Math.round(left)+'px';
  box.style.top=Math.round(top)+'px';
}
function fillVoiceMenu(){
  var box=$('tpvmenu'); if(!box) return;
  var zh=zhVoices(), h='<button type="button" role="option" data-uri="" aria-selected="'+(pickedURI?'false':'true')+'">預設</button>';
  zh.forEach(function(v){
    var id=vid(v), sel=pickedURI&&(pickedURI===id||pickedURI===v.name);
    h+='<button type="button" role="option" data-uri="'+String(id).replace(/&/g,'&amp;').replace(/"/g,'&quot;')+'" aria-selected="'+(sel?'true':'false')+'">'+escVoice(voiceLabel(v))+'</button>';
  });
  box.innerHTML=h;
}
function escVoice(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;'); }
function openVoiceMenu(force){
  var box=$('tpvmenu'), btn=$('tpvbtn'); if(!box||!btn) return;
  try{ if(SS&&SS.getVoices) SS.getVoices(); }catch(e){}   // iOS often fills the list only after a gesture
  fillVoiceMenu();
  var open=force===true?true:box.hidden;
  box.hidden=!open; btn.setAttribute('aria-expanded',open?'true':'false');
  if(open){ requestAnimationFrame(function(){ placeVoiceMenu(); }); }
  else closeVoiceMenu();
}
function onVoiceMenuClick(e){
  var b=e.target.closest('button'); if(!b) return;
  var uri=b.getAttribute('data-uri');
  closeVoiceMenu();
  setVoice(uri||'');
}
function voiceMenu(){
  var pg=$('tpgen'), pl=$('tplang');
  if(pl) pl.hidden=true;
  if(pg) pg.hidden=true;
  var btn=$('tpvbtn'), box=$('tpvmenu');
  if(btn){ btn.hidden=false; btn.setAttribute('aria-label', pickedURI&&P.voice?('朗讀聲音：'+voiceLabel(P.voice)):'朗讀聲音：預設'); }
  if(box&&!box.hidden){ fillVoiceMenu(); placeVoiceMenu(); }
  else if(box) fillVoiceMenu();
}
function onVoices(){
  var prev=P.voice&&vid(P.voice), v=pickVoice(), now=v&&vid(v);
  if(prev===now){ voiceMenu(); return; }
  P.voice=v||null;
  if(P.state==='playing'&&v){ log('voice',P.idx,v.name); start(P.idx); }
  ui();
}
function setRegion(){ if(pickedURI) return; var rs=regionsAvail(); if(rs.length<2) return; P.region=rs[(Math.max(0,rs.indexOf(P.region))+1)%rs.length];
  try{ localStorage.setItem(RKEY,P.region); }catch(e){} log('region',P.idx,P.region); applyVoice(true); ui(); }
function setGender(){ if(pickedURI) return; var gs=gendersAvail(P.region); if(gs.length<2) return; P.gender=gs[(Math.max(0,gs.indexOf(P.gender))+1)%gs.length];
  try{ localStorage.setItem(GKEY,P.gender); }catch(e){} log('gender',P.idx,P.gender); applyVoice(true); ui(); }
function hookVoices(){
  if(!SS) return;
  var n=0;
  function tick(){
    try{ SS.getVoices(); }catch(e){}
    n++;
    if(n>=8 && !_mockVoices) voicesReady=true;
    onVoices();
    if(n<8) setTimeout(tick, n<4?120:400);   // iOS Safari may never fire voiceschanged
  }
  try{
    var onCh=function(){ if(!_mockVoices && voices().length){ setTimeout(function(){ if(!_mockVoices){ voicesReady=true; onVoices(); } }, 400); } else onVoices(); };
    if(SS.addEventListener) SS.addEventListener('voiceschanged',onCh); else SS.onvoiceschanged=onCh;
  }catch(e){}
  tick();
}
function unmark(){ P.marked.forEach(function(e){ e.classList.remove('tts-on'); }); P.marked=[]; }
function mark(i){
  unmark(); var ph=P.phr[i]; if(!ph) return null;
  if(ph.title){ var t=sc.querySelector(ph.end?'.tcol .tc[data-end]':'.tcol .tc:not([data-end])'); if(t){ t.classList.add('tts-on'); P.marked.push(t); } return P.marked[0]||null; }
  ph.units.forEach(function(u){ var e=sc.querySelector('.u[data-i="'+u.i+'"]'); if(e){ e.classList.add('tts-on'); P.marked.push(e); } });
  return P.marked[0]||null;
}
function sheetOf(el){ var sh=el&&el.closest('.sheet'); return sh?st.sheets.indexOf(sh):-1; }
function follow(i){ if(api&&api.ensurePhrase) api.ensurePhrase(P.phr[i]); var e=mark(i), k=sheetOf(e); if(k>=0&&k!==st.cur){ log('turn',i,k); api.go(k,true); } if(api&&api.rememberUnit){ var ph=P.phr[i]; if(ph&&ph.title) api.rememberUnit(ph.end?-2:-1,0); else { var u=ph&&ph.units&&ph.units[0]&&ph.units[0].i; if(u!=null) api.rememberUnit(u,0); } } }
function firstOnSheet(k){
  if(api&&api.ensureSheet) api.ensureSheet(k);
  var sh=st.sheets[k]; if(!sh) return 0;
  if(P.phr[0]&&P.phr[0].title&&!P.phr[0].end&&sh.querySelector('.tcol .tc:not([data-end])')) return 0;   // first page starts with the opening 經名
  var us=sh.querySelectorAll('.u[data-i]'), m=Infinity;
  for(var q=0;q<us.length;q++) m=Math.min(m,+us[q].dataset.i);
  if(m===Infinity){ for(var s2=k+1;s2<st.sheets.length;s2++){ var f=st.sheets[s2].querySelector('.u[data-i]'); if(f){ m=+f.dataset.i; break; } } }
  if(m===Infinity && sh.querySelector('.tcol .tc[data-end]')){
    for(var i=P.phr.length-1;i>=0;i--) if(P.phr[i].end) return i;   // last page is the closing 經名
  }
  return m===Infinity?0:(P.u2p[m]!=null?P.u2p[m]:0);
}

/* ---- player ---- */
function cancelNow(){ try{ SS.cancel(); }catch(e){} }
function speak(i,sync){
  var g=++P.gen; clearTimeout(P.wd); P.idx=i;
  if(i>=P.phr.length){ if(st.prog&&!st.prog.complete){ var last=P.phr[P.phr.length-1]; P.waiting=i; P.waitUnit=last&&last.units&&last.units.length?last.units[last.units.length-1].i:null; log('wait',i,P.waitUnit); return; } log('done',i); P.state='idle'; unmark(); ui(); msg('朗讀完畢'); return; }
  follow(i);
  var txt=spoken(P.phr[i]);
  if(!/[^\s，。、；：！？]/.test(txt)){ setTimeout(function(){ if(g===P.gen&&P.state==='playing') speak(i+1); },0); return; }
  var u=new UT(txt); u.lang=speakLang(P.voice); u.rate=P.rate;
  try{ if(P.voice) u.voice=P.voice; }catch(e){}   // mock / non-SpeechSynthesisVoice objects must not throw
  u.onstart=function(){ if(g===P.gen) log('start',i); };
  u.onend=function(){ if(g!==P.gen){ log('stale-end',i); return; } log('end',i); clearTimeout(P.wd); P.errs=0; if(P.state==='playing') speak(i+1); };
  u.onerror=function(e){ if(g!==P.gen) return; var er=e&&e.error; log('error',i,er);
    if(er==='interrupted'||er==='canceled') return;
    if(er==='not-allowed'){ P.gen++; P.state='paused'; P.pausedSheet=st.cur; ui(); msg('瀏覽器要先點一下才能朗讀，請再按「▶ 繼續」。'); return; }
    if(++P.errs>3){ stop(); msg('朗讀發生錯誤（'+er+'），已停止。'); return; }
    speak(i+1); };
  P.cur=u;   // keep a reference (Chrome may otherwise drop the events)
  function go(){ if(g!==P.gen||P.state!=='playing') return; log('speak',i,txt);
    try{ SS.speak(u); }catch(e){ log('error',i,String(e&&e.message||e)); return; }
    var lim=8000+Array.from(txt).length*700/P.rate;   // no onend in time (engine stuck): skip to the next phrase
    P.wd=setTimeout(function(){ if(g!==P.gen||P.state!=='playing') return; log('watchdog',i); P.gen++; cancelNow(); setTimeout(function(){ if(P.state==='playing') speak(i+1); },150); },lim); }
  if(sync) go(); else setTimeout(go,0);
}
function start(i){
  P.state='playing'; ui();
  if(SS.speaking||SS.pending){ P.gen++; cancelNow(); var g=P.gen; setTimeout(function(){ if(g===P.gen&&P.state==='playing') speak(i,true); },120); }
  else speak(i,true);   // synchronously inside the tap: iOS only allows speech started by a user gesture
}
function play(at){
  if(!SS||!UT){ msg('這個瀏覽器不支援朗讀（speechSynthesis）。'); return; }
  if(!st.book||!st.sheets.length) return;
  if(P.state==='playing'&&at==null) return;
  try{ if(SS.getVoices) SS.getVoices(); }catch(e){}
  var v=(P.state!=='idle'&&P.voice)?P.voice:pickVoice();
  if(v===null){ msg('這台裝置沒有中文語音，無法朗讀。可在系統設定加入「中文（臺灣）」語音後再試。',9000); return; }
  P.voice=v||null;
  if(v&&P.region==='TW'&&!isTW(v)) msg('這台裝置找不到臺灣國語語音，改用「'+v.name+'」，讀音可能不同。可在上方改地區，或照說明加裝臺灣語音。',9000);
  if(!P.phr.length) build();
  var i=at!=null?at:(P.state==='paused'&&st.cur===P.pausedSheet)?P.idx:firstOnSheet(st.cur);
  log(at!=null?'jump':P.state==='paused'?'resume':'play',i,v?v.name:'(lang zh-TW)');
  start(i);
}
function pause(){ if(P.state!=='playing') return; P.gen++; clearTimeout(P.wd); P.state='paused'; P.pausedSheet=st.cur; cancelNow(); log('pause',P.idx); ui(); }
function stop(){ var was=P.state; P.gen++; clearTimeout(P.wd); P.state='idle'; P.pausedSheet=-1; cancelNow(); unmark(); if(was!=='idle') log('stop',P.idx); ui(); }
function setRate(){
  var was=P.state, title=false, end=false, ui0=null;
  if(P.phr.length&&P.phr[P.idx]){ var ph=P.phr[P.idx]; title=!!ph.title; end=!!ph.end; ui0=ph.units&&ph.units[0]&&ph.units[0].i; }
  P.rate=RATES[(RATES.indexOf(P.rate)+1)%RATES.length]; try{ localStorage.setItem('reader.ttsRate',P.rate); }catch(e){}
  if(P.phr.length) build();
  var i=0;
  if(title){ for(var k=0;k<P.phr.length;k++) if(P.phr[k].title&&!!P.phr[k].end===end){ i=k; break; } }
  else if(ui0!=null&&P.u2p[ui0]!=null) i=P.u2p[ui0];
  P.idx=i; log('rate',i,P.rate); ui();
  if(was==='playing') start(i);
}
/* tap/click a character -> read from the phrase that contains it (the reader has no tap/swipe paging on the text) */
function phraseAt(el){
  if(!P.phr.length) build();
  var i=+el.dataset.i; if(P.u2p[i]!=null) return P.u2p[i];
  var us=sc.querySelectorAll('.u[data-i]');   // a unit outside any phrase (should not happen): next phrase after it
  for(var q=0;q<us.length;q++){ var j=+us[q].dataset.i; if(j>i&&P.u2p[j]!=null) return P.u2p[j]; }
  return null;
}
sc.addEventListener('click',function(e){
  if(e.button||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey) return;
  var tcel=e.target.closest&&e.target.closest('.tcol .tc');
  if(st.book&&tcel){ if(!P.phr.length) build();
    if(tcel.getAttribute('data-end')){ for(var i=P.phr.length-1;i>=0;i--) if(P.phr[i].end){ log('tap',i,'title-end'); play(i); return; } }
    else if(P.phr[0]&&P.phr[0].title){ log('tap',0,'title'); play(0); }
    return; }
  var el=e.target.closest&&e.target.closest('.u[data-i]'); if(!el||!st.book) return;
  var sel=window.getSelection&&window.getSelection(); if(sel&&!sel.isCollapsed&&String(sel).length) return;   // selecting text
  var k=phraseAt(el); if(k==null) return;
  log('tap',k,el.dataset.i);
  play(k);
});
tp.onclick=function(){ P.state==='playing'?pause():play(); };
if(pp) pp.onclick=tp.onclick; if(ps) ps.onclick=stop; if(pr) pr.onclick=setRate;
(function(){ var g=$('tpgen'), l=$('tplang'); if(g) g.onclick=setGender; if(l) l.onclick=setRegion; })();
D.addEventListener('visibilitychange',function(){ if(D.hidden&&P.state==='playing'){ log('hidden',P.idx); pause(); } });
window.addEventListener('pagehide',function(){ stop(); });
D.addEventListener('click',function(e){ var a=e.target.closest&&e.target.closest('a[href]'); if(a&&P.state!=='idle'){ log('nav',P.idx,a.getAttribute('href')); stop(); } },true);
hookVoices();
(function(){
  var btn=$('tpvbtn'), box=$('tpvmenu');
  if(btn) btn.onclick=function(e){ e.stopPropagation(); openVoiceMenu(); };
  if(box) box.onclick=onVoiceMenuClick;
  D.addEventListener('click',function(e){ var m=$('tpvmenu'), b=$('tpvbtn'); if(!m||m.hidden) return; if((m.contains&&m.contains(e.target))||(b&&b.contains&&b.contains(e.target))) return; closeVoiceMenu(); },true);
  D.addEventListener('keydown',function(e){ if(e.key==='Escape') closeVoiceMenu(); });
  window.addEventListener('resize',function(){ var m=$('tpvmenu'); if(m&&!m.hidden) placeVoiceMenu(); });
})();
function retarget(){ var ph=P.phr[P.idx], title=ph&&ph.title, end=ph&&ph.end, ui0=ph&&ph.units&&ph.units[0]&&ph.units[0].i;
  build(); var i=0;
  if(title){ for(var k=0;k<P.phr.length;k++) if(P.phr[k].title&&!!P.phr[k].end===end){ i=k; break; } }
  else if(ui0!=null&&P.u2p[ui0]!=null) i=P.u2p[ui0];
  else i=Math.min(P.idx, Math.max(0,P.phr.length-1));
  P.idx=i; return i; }
(window.__readerHooks=window.__readerHooks||[]).push(function(n){
  if(n==='book'){ stop(); P.phr=[]; P.waiting=null; P.waitUnit=null; P.bookId=st.book&&st.book.id; loadSubs(P.bookId); }
  else if(n==='progress'){ if(P.state==='idle'){ P.phr=[]; P.waiting=null; P.waitUnit=null; }
    else { var waitU=P.waitUnit, wasWaiting=P.waiting!=null, i=retarget(), e=mark(i);
      if(wasWaiting&&P.state==='playing'){ var ni=i; if(waitU!=null&&P.u2p[waitU]!=null) ni=P.u2p[waitU]+1; P.waiting=null; P.waitUnit=null;
        if(ni<P.phr.length) speak(ni); else { P.waiting=ni; P.waitUnit=waitU; log('wait',ni,waitU); } }
      else if(P.state==='playing'){ var k=sheetOf(e); if(k>=0&&k!==st.cur) api.go(k,false); } else P.pausedSheet=st.cur; } }
  else if(n==='layout'){ if(P.phr.length){ if(P.state!=='idle'){ var i=retarget(); var e=mark(i); if(P.state==='playing'){ var k=sheetOf(e); if(k>=0&&k!==st.cur) api.go(k,false); } else P.pausedSheet=st.cur; } else P.phr=[]; } }
});
if(st.book){ P.bookId=st.book.id; loadSubs(P.bookId); }
ui();
window.__tts={P:P,pickVoice:pickVoice,isTW:isTW,isHK:isHK,isCN:isCN,voiceGender:voiceGender,voiceRegion:voiceRegion,mapGender:mapGender,voiceLabel:voiceLabel,zhVoices:zhVoices,setVoices:setVoices,setVoice:setVoice,openVoiceMenu:openVoiceMenu,closeVoiceMenu:closeVoiceMenu,pickedURI:function(){return pickedURI;},restoreVoice:function(){ pickedURI=saved()||''; var v=pickVoice(); P.voice=v||null; voiceMenu(); return {picked:pickedURI, name:v&&v.name}; },play:play,pause:pause,stop:stop,spoken:function(i){ if(!P.phr.length) build(); return spoken(P.phr[i]); },build:build,firstOnSheet:firstOnSheet,phraseCap:phraseCap,unitInfo:unitInfo,setRate:setRate,setRegion:setRegion,setGender:setGender};
})();
