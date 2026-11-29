/* 注音經文 reader: loads books/index.json + books/<id>.json and lays the text out in the browser.
   直書 right-to-left, one character = one cell (漢字 + 注音 on its right), paginated by the visible viewport:
   one sheet (a page, or two side by side on wide screens — right page first) = one screen, a sentence is never
   split across pages, gaps between sheets, scroll-snap. Re-paginates on resize / rotation / A−A＋. */
(function(){
'use strict';
var D=document, R=D.documentElement, $=function(i){return D.getElementById(i);};
var sc=$('sc'), app=$('app');
var VF={'「':'﹁','」':'﹂','『':'﹃','』':'﹄','（':'︵','）':'︶','《':'︽','》':'︾','〈':'︿','〉':'﹀','【':'︻','】':'︼','〔':'︹','〕':'︺','—':'︱','…':'︙','─':'︱'};
var OPEN='「『（《〈【〔', END='，。、；：！？」』）》〉】〕';
var TONES='ˊˇˋ';
var st={book:null,items:[],sheets:[],pages:[],cur:0,s:0,spread:false,rt:0,imm:false,native:false};
/* corner ornament (捲草角花): drawn for the top-left corner, symmetric about its diagonal; the other corners are CSS mirror
   images. Heart with its tip in the corner and a spiral in each lobe; from it a scroll arm runs along each edge and
   ends in a curl. Double outline = a thick ink stroke with a thin paper-coloured stroke on top. */
var CN_HALF='M2 2C10 0 26 0 29 9C31 16 24 21 17 17'+                               // heart: upper half (tip in the corner -> lobe -> cleft)
  'M9 6C15 3 24 6 22 11C20.5 15 15 14.5 15.5 11C16 8.5 19 8.6 19 10.4'+           // spiral in the upper lobe
  'M17 17C24 19 28 14 33 11C38 8 44 8 47 10C51 13 49 19 44.5 18.5C41 18 41 13.5 44 13.3C46 13.2 46.5 15.4 45 16'+  // arm along the top edge, ending in a curl
  'M33 11C33.5 15 37 16.5 40 15.5'+                                                // small leaf on the arm
  'M47 10C49 6 52 3 56 2.2L64 2.2';                                                // tail running into the frame line
var CN_PATH=CN_HALF+' '+CN_HALF.replace(/(-?[\d.]+)\s+(-?[\d.]+)/g,function(_,x,y){return y+' '+x;});   // mirror across the diagonal
var CORNER='<svg class="cn %C" viewBox="0 0 64 64" aria-hidden="true" fill="none" stroke-linecap="round" stroke-linejoin="round">'+
  '<path d="M0 0L54 0L54 12L22 12L12 22L12 54L0 54Z" style="fill:var(--paper)" stroke="none"/>'+   // the frame lines stop at the ornament
  '<path d="'+CN_PATH+'" stroke="currentColor" stroke-width="3"/><path d="'+CN_PATH+'" style="stroke:var(--paper)" stroke-width="1"/></svg>';
function cnum(n){var d='〇一二三四五六七八九';if(n<=10)return n===10?'十':d[n];if(n<20)return '十'+(n%10?d[n%10]:'');
  if(n<100)return d[Math.floor(n/10)]+'十'+(n%10?d[n%10]:'');
  if(n>=1000){var q=Math.floor(n/1000),r=n%1000;return d[q]+'千'+(r?(r<100?'〇':'')+(r>=10&&r<20?'一':'')+(r<10?d[r]:cnum(r)):'');}
  var h=Math.floor(n/100),r=n%100;return d[h]+'百'+(r?(r<10?'〇'+d[r]:(r<20?'一':'')+cnum(r)):'');}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function cellHTML(ch,zy){
  if(ch==='\u3000'||ch===' ') return '<span class="c p sp"><span class="h">\u3000</span></span>';
  if(!zy||zy==='-') return '<span class="c p"><span class="h">'+esc(VF[ch]||ch)+'</span></span>';
  var light=zy.charAt(0)==='˙', b=zy.replace(/^˙/,''), t=TONES.indexOf(b.slice(-1))>=0?b.slice(-1):''; if(t) b=b.slice(0,-1);
  return '<span class="c"><span class="h">'+esc(ch)+'</span><span class="z" aria-hidden="true">'+(light?'<span class="l">˙</span>':'')+esc(b)+(t?'<span class="t">'+t+'</span>':'')+'</span></span>';
}
/* book -> items: {t:'brk', w} (start a new column, w = extra gap in columns), {t:'head', units}, {t:'sent', units}
   unit = {k: cells, html}; opening punctuation sticks to the next char, closing punctuation to the previous unit */
function toUnits(text,zy){
  var ch=Array.from(text), zs=String(zy).trim().split(/\s+/);
  if(zs.length!==ch.length) console.warn('zy count mismatch',text,ch.length,zs.length);
  var us=[],pend=[];
  ch.forEach(function(c,i){var z=zs[i]||'-', p=(z==='-');
    if(p&&OPEN.indexOf(c)>=0){pend.push([c,z]);return;}
    if(p&&us.length&&!pend.length&&c!=='\u3000'){us[us.length-1].push([c,z]);return;}
    us.push(pend.concat([[c,z]]));pend=[];});
  if(pend.length) us.push(pend);
  return us.map(function(u){return {k:u.length,cs:u,end:END.indexOf(u[u.length-1][0])>=0||u[u.length-1][0]==='\u3000',html:u.map(function(x){return cellHTML(x[0],x[1]);}).join('')};});
}
function sentences(us){var out=[],cur=[];us.forEach(function(u){cur.push(u);if(u.end){out.push(cur);cur=[];}});if(cur.length)out.push(cur);return out;}
function buildItems(b, startIdx, fromStart){
  var it=[], first=!!fromStart, idx=startIdx||0;
  (b.blocks||[]).forEach(function(bl){
    if(bl.type==='heading'){ it.push({t:'brk',w:first?0:.5}); var us=toUnits(bl.lines[0][0],bl.lines[0][1]); us.forEach(function(u){u.i=idx++;}); it.push({t:'head',units:us}); first=false; return; }
    if(bl.type==='section'){ it.push({t:'page'}); return; }
    it.push({t:'brk',w:first?0:.4});
    bl.lines.forEach(function(ln,j){
      if(j&&bl.type==='verse') it.push({t:'brk',w:0});
      var us=toUnits(ln[0],ln[1]); us.forEach(function(u){u.i=idx++;});
      if(bl.type==='verse') it.push({t:'sent',units:us});            // a verse line is kept on one page
      else sentences(us).forEach(function(s){it.push({t:'sent',units:s});});
    });
    first=false;
  });
  return it;
}
/* ---- pagination ---- */
function px(){return parseFloat(getComputedStyle(R).getPropertyValue('--s'))||30;}
function metrics(){var cs=getComputedStyle(R);return {cw:parseFloat(cs.getPropertyValue('--cw'))||1.72,ch:parseFloat(cs.getPropertyValue('--ch'))||1.26};}
function defSize(){var w=window.innerWidth,h=window.innerHeight;return w>=900?Math.max(26,Math.min(36,Math.round(h/24))):Math.max(22,Math.min(30,Math.round(Math.min(w/13.5,h/27))));}
function sizeKey(){return 'reader.d.'+(window.innerWidth>=900?'w':'n');}   // A−/A＋ offset in px, on top of the book's scale
function bookScale(){var b=st.book,v=b&&+(b.scale||b.fontScale);return v>0.4&&v<2?v:1;}
function curSize(){return Math.max(16,Math.min(60,Math.round(defSize()*bookScale())+(st.d||0)));}
function ensureSprite(){
  if($('cn-sprite')) return;
  var s=D.createElementNS('http://www.w3.org/2000/svg','svg');
  s.id='cn-sprite'; s.setAttribute('aria-hidden','true');
  s.setAttribute('focusable','false');
  /* off-document sprite: one path definition, reused by every corner via <use> */
  s.innerHTML='<symbol id="cn-orn" viewBox="0 0 64 64" fill="none" stroke-linecap="round" stroke-linejoin="round">'+
    '<path d="M0 0L54 0L54 12L22 12L12 22L12 54L0 54Z" style="fill:var(--paper)" stroke="none"/>'+
    '<path d="'+CN_PATH+'" stroke="currentColor" stroke-width="3"/>'+
    '<path d="'+CN_PATH+'" style="stroke:var(--paper)" stroke-width="1"/></symbol>';
  D.body.appendChild(s);
}
var CN_USE='<svg class="cn %C" viewBox="0 0 64 64" aria-hidden="true" focusable="false">'+
  '<use href="#cn-orn" xlink:href="#cn-orn"/></svg>';
function leafSkeleton(cls){
  var l=D.createElement('div'); l.className='leaf'+(cls?' '+cls:'');
  l.innerHTML='<div class="side"><span class="sn"></span><span class="pg"></span></div><div class="fr">'+
    ['tr','tl','br','bl'].map(function(c){return CN_USE.replace('%C',c);}).join('')+'<div class="bd"></div></div>';
  return l;
}
function paginate(anchor){
  var b=st.book; if(!b) return;
  var s=curSize(); st.s=s; R.style.setProperty('--s',s+'px');
  var W=sc.clientWidth, H=sc.clientHeight; if(H<120||W<120) return;
  var sp=W<600?8:14, gut=W<600?0:Math.round(s*.9);
  st.spread=W>=900&&W>H*1.15;
  sc.style.setProperty('--sp',sp+'px'); sc.style.setProperty('--gut',gut+'px');
  var LH=H-2*sp, LW=st.spread?Math.min((W-2*sp-gut)/2,LH*0.82):Math.min(W-2*sp,st.spread?9999:LH*0.9);
  if(!st.spread&&W>=600) LW=Math.min(W-2*sp,Math.max(LH*0.72,Math.min(W-2*sp,560)));
  if(W<600) LW=W-2*sp;
  // measure the text box of an empty leaf
  sc.innerHTML=''; var sh=D.createElement('div'); sh.className='sheet'; sh.style.height=H+'px'; var pr=leafSkeleton('r'); pr.style.width=LW+'px'; sh.appendChild(pr); sc.appendChild(sh);
  var fr=pr.querySelector('.fr'), padV=Math.round(s*1.05), padH=Math.round(s*.42);
  var BW=fr.clientWidth-2*padH, BH=fr.clientHeight-2*padV;
  var m=metrics(), cellH=s*m.ch, colW=s*m.cw+2*s*.12+1;
  var rows=Math.max(4,Math.floor(BH/cellH)), cols=Math.max(2,Math.floor(BW/colW));
  var cw=BW/cols;                      // columns spread evenly over the box (界行)
  var topPad=Math.max(0,(BH-rows*cellH)/2);
  // fill: pages = [{cols:[[html...]], title:bool}]
  var pages=[], pg=null, c=0, n=0, colArr=null;
  function newPage(){pg={cols:[],first:pages.length===0};pages.push(pg);c=0;n=0;colArr=null;}
  function newCol(extra){ if(colArr&&colArr.extra==null) {} colArr={u:[],ui:[],gap:extra||0,uid:[]}; pg.cols.push(colArr); c+=1+(extra||0); n=0; }
  newPage();
  // title page: 經名 + 譯者 columns (only when the first 卷／品 is present)
  var showTitle=!st.prog||st.prog.loaded[0];
  var titleW=Math.min(cols-1, b.translator?2:1.3);
  if(showTitle){ pg.title=true; c=titleW; colArr=null; }
  function sim(units,forceCol){ // columns this sentence needs from the current state; returns end c
    var cc=c, nn=n, has=!!colArr;
    if(forceCol||!has){cc+=1+(forceCol&&forceCol.w||0);nn=0;has=true;}
    units.forEach(function(u){ if(nn+u.k>rows){cc+=1;nn=0;} nn+=u.k; });
    return cc;
  }
  function put(units,forceCol){
    if(forceCol||!colArr) newCol(forceCol&&forceCol.w);
    units.forEach(function(u){ if(n+u.k>rows){ if(c+1>cols){newPage();} newCol(0);} colArr.u.push(u.html); colArr.ui.push(u.i); n+=u.k; });
  }
  var pendBrk=null, idx=0;
  st.items.forEach(function(it){
    if(it.t==='page'){ if(pg.cols.length||pg.title&&pg.cols.length) newPage(); pendBrk=null; return; }
    if(it.t==='brk'){ pendBrk={w:it.w}; return; }
    var units=it.units; if(units.length&&units[0].i!=null) idx=units[units.length-1].i+1; else units.forEach(function(u){u.i=idx++;});
    var fc=pendBrk; pendBrk=null;
    if(it.t==='head'){ fc=fc||{w:0}; }
    var endc=sim(units,fc);
    if(endc>cols && (pg.cols.length||pg.title)){
      // does not fit in what is left of this page: start the next page (a sentence is never split, unless it is longer than a page)
      var c0=c,n0=n,ca=colArr; newPage(); var endc2=sim(units,{w:0});
      if(endc2>cols){ /* longer than a page: flow across pages */ }
      put(units,{w:0});
    } else put(units,fc);
    if(it.t==='head'){ colArr.head=true; colArr=null; }
    units.forEach(function(u){ (colArr||pg.cols[pg.cols.length-1]).uid.push(u.i); });
  });
  /* 經末經名 (River 2026-11-21 / 2026-11-23): same column as the first page, no translator; visual size is smaller (CSS .tcol.end .tc).
     Reuse leftover columns on the last page so existing text columns do not reflow; otherwise a new last page.
     The title is a page flag (like pg.title), not a text column, so layout tests that compare cols stay stable.
     If the last sentence of the text is already the 經名 (punctuation ignored), do not add a second copy. */
  function lastSentIsTitle(){ var title=String(b.title||'').replace(/[。．.\s　]/g,''); if(!title) return false;
    var last=''; st.items.forEach(function(it){ if(it.t==='sent'||it.t==='head') last=it.units.map(function(u){return (u.cs||[]).map(function(x){return x[0];}).join('');}).join(''); });
    return last.replace(/[。．.\s　]/g,'')===title; }
  var endW=Math.min(cols-1, 1.3);
  if(pages.length && b.title && !lastSentIsTitle() && !(st.prog&&!st.prog.complete)){
    if((c+endW>cols) && (pg.cols.length||pg.title)) newPage();
    pages[pages.length-1].endTitle=true;
  }
  st.pages=pages;
  /* layout metrics used when (un)mounting a sheet; pagination itself is in-memory (pages[]), no per-page DOM yet */
  var per=st.spread?2:1, nS=Math.ceil(pages.length/per), known=true;
  st.layout={H:H,LW:LW,per:per,padV:padV,padH:padH,cw:cw,cellH:cellH,rows:rows,topPad:topPad,s:s,known:known};
  st.virt=true;
  ensureSprite();
  renderScaffold(nS, H, per, known);
  // keep the reader's place
  var k=0; if(anchor!=null){ for(var q=0;q<pages.length;q++){ if(pages[q].cols.some(function(cl){return cl.uid.indexOf(anchor)>=0;})){k=Math.floor(q/per);break;} } }
  go(k,false);
  hook('layout');
}
/* ---- virtualized sheets: only current ± a few are filled; others are empty placeholders of the same height ---- */
var VPAD_SPREAD=3, VPAD_SINGLE=4;
function renderScaffold(nS, H, per, known){
  sc.innerHTML=''; st.sheets=[];
  for(var si=0;si<nS;si++){
    if(si){ var g=D.createElement('div'); g.className='gap'; g.setAttribute('aria-hidden','true'); if(known){ var p1=si*per+1; g.textContent=per===2&&st.pages[si*per]?p1+'・'+(p1+1):String(p1); } sc.appendChild(g); }
    var sheet=D.createElement('div'); sheet.className='sheet'; sheet.style.height=H+'px'; sheet.dataset.i=si; sheet.dataset.full='0';
    sc.appendChild(sheet); st.sheets.push(sheet);
  }
}
function fillLeaf(pi, sideCls){
  var L=st.layout, b=st.book, P=st.pages[pi], leaf=leafSkeleton(sideCls);
  leaf.style.width=L.LW+'px';
  if(!P){ leaf.classList.add('blank'); return leaf; }
  leaf.dataset.p=pi;
  leaf.querySelector('.sn').textContent=b.short||b.title; leaf.querySelector('.pg').textContent=L.known?String(pi+1):'';
  var bd=leaf.querySelector('.bd'); bd.style.cssText='top:'+L.padV+'px;bottom:'+L.padV+'px;right:'+L.padH+'px;left:'+L.padH+'px';
  var h='', cw=L.cw, cellH=L.cellH, rows=L.rows, topPad=L.topPad, s=L.s;
  if(P.title){ var tfs=Math.min(s*1.3,rows*cellH*.94/(Array.from(b.title).length*1.18),cw*1.25*.8);
    h+='<div class="col tcol" style="width:'+(cw*(b.translator?1.25:1.3))+'px;height:'+(rows*cellH)+'px"><div class="tc" style="font-size:'+tfs.toFixed(1)+'px">'+esc(b.title)+'</div></div>';
    if(b.translator) h+='<div class="col tcol" style="width:'+(cw*.75)+'px;height:'+(rows*cellH)+'px;justify-content:flex-end"><div class="tt">'+esc(b.translator)+'</div></div>'; }
  P.cols.forEach(function(cl){ var w=cw;
    h+='<div class="col'+(cl.head?' hd':'')+'" data-u="'+(cl.uid[0]!=null?cl.uid[0]:'')+'" style="width:'+w+'px;height:'+(rows*cellH+topPad)+'px;padding-top:'+topPad+'px;'+(cl.gap?'margin-right:'+(cw*cl.gap)+'px;':'')+'">'+cl.u.map(function(x,q){ return '<span class="u" data-i="'+cl.ui[q]+'">'+x+'</span>'; }).join('')+'</div>'; });
  if(P.endTitle){
    h+='<div class="col tcol end" style="width:'+(cw*1.3)+'px;height:'+(rows*cellH)+'px"><div class="tc" data-end="1">'+esc(b.title)+'</div></div>'; }
  bd.innerHTML=h;
  return leaf;
}
function mountSheet(si){
  var sheet=st.sheets[si], L=st.layout; if(!sheet||!L||sheet.dataset.full==='1') return;
  var per=L.per, frag=D.createDocumentFragment();
  for(var j=0;j<per;j++){
    frag.appendChild(fillLeaf(si*per+j, per===2?(j===0?'r':''):''));
  }
  sheet.innerHTML=''; sheet.appendChild(frag); sheet.dataset.full='1';
}
function unmountSheet(si){
  var sheet=st.sheets[si]; if(!sheet||sheet.dataset.full!=='1') return;
  sheet.innerHTML=''; sheet.dataset.full='0';
}
function ensureWindow(center){
  var n=st.sheets.length; if(!n||!st.layout) return;
  var pad=st.layout.per===2?VPAD_SPREAD:VPAD_SINGLE;
  var lo=Math.max(0,(center|0)-pad), hi=Math.min(n-1,(center|0)+pad);
  var i;
  for(i=0;i<n;i++){ if(i<lo||i>hi) unmountSheet(i); }
  for(i=lo;i<=hi;i++) mountSheet(i);
}
function sheetOfUnit(uid){
  if(uid==null||!st.pages||!st.layout) return -1;
  var per=st.layout.per||1;
  if(uid===-1) return 0;
  if(uid===-2){ for(var q=st.pages.length-1;q>=0;q--) if(st.pages[q].endTitle) return Math.floor(q/per); return Math.floor((st.pages.length-1)/per); }
  for(var p=0;p<st.pages.length;p++){
    var P=st.pages[p];
    if(P.cols.some(function(cl){ return (cl.uid&&cl.uid.indexOf(uid)>=0)||(cl.ui&&cl.ui.indexOf(uid)>=0); })) return Math.floor(p/per);
  }
  return -1;
}
function ensureSheet(si){ if(si>=0) ensureWindow(si); }
function ensurePhrase(ph){
  if(!ph) return;
  if(ph.title){ ensureWindow(ph.end?(st.sheets.length-1):0); return; }
  var u=ph.units&&ph.units[0]&&ph.units[0].i;
  var k=sheetOfUnit(u); if(k>=0) ensureWindow(k);
}
function hook(n){ (window.__readerHooks||[]).forEach(function(f){ try{ f(n,st); }catch(e){ console.error(e); } }); }
function anchorNow(){ var sh=st.sheets[st.cur]; if(!sh) return null; var cl=sh.querySelectorAll('.col[data-u]'); for(var i=0;i<cl.length;i++){ if(cl[i].dataset.u!=='') return +cl[i].dataset.u; } return null; }
function relayout(){ paginate(anchorNow()); }
function later(){ clearTimeout(st.rt); st.rt=setTimeout(relayout,150); }
/* ---- paging ---- */
function label(){ var n=st.sheets.length, per=st.spread?2:1, el=$('pn');
  $('pv').disabled=!n||st.cur<=0; $('nx').disabled=!n||st.cur>=n-1;
  if(!n){ el.textContent=''; return; }
  var a=st.cur*per+1, b=Math.min(st.pages.length,st.cur*per+per);
  var cur=(a===b?'第'+a+'頁':'第'+a+'・'+b+'頁');
  /* never show an estimate. total only when complete; mid-book island hides current numbers until the prefix from 1 is known */
  if(!st.prog||st.prog.complete){ el.textContent=cur+' ／ '+st.pages.length; return; }
  el.innerHTML='<span class="pcur"></span><span class="ptot is-pending" aria-hidden="true"></span>';
  el.querySelector('.pcur').textContent=numsKnown()?cur:''; }
window.__readerAPI={st:st,go:function(k,smooth){go(k,smooth);},relayout:function(){relayout();},gotoSection:function(s){return gotoSection(s);},
  ensureSheet:function(si){ensureSheet(si);},ensurePhrase:function(ph){ensurePhrase(ph);},sheetOfUnit:sheetOfUnit};
function go(k,smooth){ var n=st.sheets.length; if(!n) return; k=Math.max(0,Math.min(n-1,k)); st.cur=k; ensureWindow(k); sc.scrollTo({top:st.sheets[k].offsetTop,behavior:smooth?'smooth':'auto'}); label(); laterPos(); }
function step(d){ go(st.cur+d,true); }
sc.addEventListener('scroll',function(){ if(st.sf) return; st.sf=requestAnimationFrame(function(){ st.sf=0; var y=sc.scrollTop+sc.clientHeight*.4,k=0; for(var i=0;i<st.sheets.length;i++){ if(st.sheets[i].offsetTop<=y) k=i; else break; } if(k!==st.cur){ st.cur=k; label(); laterPos(); } ensureWindow(k); }); },{passive:true});
$('pv').onclick=function(){step(-1);}; $('nx').onclick=function(){step(1);};
$('fm').onclick=function(){ zoom(-2); }; $('fp').onclick=function(){ zoom(2); };
function zoom(d){ var a=anchorNow(), b=Math.round(defSize()*bookScale()); st.d=Math.max(16-b,Math.min(60-b,(st.d||0)+d)); try{localStorage.setItem(sizeKey(),st.d);}catch(e){} paginate(a); }
/* ---- fullscreen: Fullscreen API (+webkit); iPhone Safari has no element fullscreen -> immersive mode (bars hidden) ---- */
function fsEl(){ return D.fullscreenElement||D.webkitFullscreenElement||null; }
function setImm(on){ st.imm=on; R.classList.toggle('imm',on); $('fx').hidden=!on; later(); }
function enterFs(){ var rq=R.requestFullscreen||R.webkitRequestFullscreen; st.native=false;
  if(rq&&(D.fullscreenEnabled||D.webkitFullscreenEnabled)){ try{ var p=rq.call(R); st.native=true; if(p&&p.catch) p.catch(function(){st.native=false;}); }catch(e){ st.native=false; } }
  setImm(true); try{sc.focus({preventScroll:true});}catch(e){} }
function exitFs(){ if(fsEl()){ var ex=D.exitFullscreen||D.webkitExitFullscreen; try{ var p=ex.call(D); if(p&&p.catch)p.catch(function(){}); }catch(e){} } st.native=false; setImm(false); }
function onFs(){ if(!fsEl()&&st.imm&&st.native){ st.native=false; setImm(false); } else later(); }
D.addEventListener('fullscreenchange',onFs); D.addEventListener('webkitfullscreenchange',onFs);
$('fs').onclick=function(){ st.imm?exitFs():enterFs(); }; $('fx').onclick=exitFs;
/* ☰ 旁的全螢幕鈕 (River 2026-11-21)：Tesla UA → youtube.com/redirect?q=…?q=fullscreen#hash（只在按下時，絕不自動跳）；
   其他支援 requestFullscreen 就進出全螢幕；都不支援就不顯示。右側舊 #fs 隱藏，改由左側 #tfs 處理。 */
function isTesla(){ return /Tesla/i.test(navigator.userAgent||''); }
function canNativeFs(){ var el=D.documentElement; return !!(el.requestFullscreen||el.webkitRequestFullscreen)&&(D.fullscreenEnabled||D.webkitFullscreenEnabled); }
function teslaFullscreen(){ var q=new URLSearchParams(location.search); q.set('q','fullscreen');
  location.href='https://www.youtube.com/redirect?q='+encodeURIComponent(location.origin+location.pathname+'?'+q.toString()+location.hash); }
window.__teslaFullscreen=teslaFullscreen; window.__isTesla=isTesla; window.__canNativeFs=canNativeFs;
function onTfs(e){ e.preventDefault(); if(isTesla()) teslaFullscreen(); else if(st.imm) exitFs(); else enterFs(); }
function placeFs(){ var show=isTesla()||canNativeFs();
  ['tfs','tfsLib'].forEach(function(id){ var b=$(id); if(!b) return; b.hidden=!show; b.setAttribute('aria-hidden',show?'false':'true');
    b.title=isTesla()?'全螢幕（Tesla 車機）':'全螢幕（Esc 離開）'; });
  var old=$('fs'); if(old){ old.hidden=true; old.setAttribute('aria-hidden','true'); } }
placeFs();
var tfs=$('tfs'); if(tfs) tfs.onclick=onTfs;
var tfs2=$('tfsLib'); if(tfs2) tfs2.onclick=onTfs;
D.addEventListener('keydown',function(e){
  if(!st.book||e.ctrlKey||e.metaKey||e.altKey) return; var tn=(e.target&&e.target.tagName)||'';
  if(e.key==='Escape'||e.key==='Esc'){ if(st.imm){ e.preventDefault(); exitFs(); } return; }
  if(tn==='INPUT'||tn==='SELECT'||tn==='TEXTAREA') return;
  var k=e.key,d=0;
  if(k==='ArrowDown'||k==='ArrowLeft'||k==='PageDown') d=1;            // 直書: the next page is to the left / below
  else if(k==='ArrowUp'||k==='ArrowRight'||k==='PageUp') d=-1;
  else if(k===' '||k==='Spacebar'){ if(tn==='BUTTON') return; d=e.shiftKey?-1:1; }
  else if(k==='Home'){ e.preventDefault(); go(0,true); return; } else if(k==='End'){ e.preventDefault(); go(st.sheets.length-1,true); return; }
  if(d){ e.preventDefault(); step(d); }
});
window.addEventListener('resize',later); window.addEventListener('orientationchange',later);
if(window.visualViewport) window.visualViewport.addEventListener('resize',later);
/* ---- load ---- */
function getJSON(u){ return fetch(u,{cache:'no-cache'}).then(function(r){ if(!r.ok) throw new Error(u+' '+r.status); return r.json(); }); }
function keepFs(href){ var q=new URLSearchParams(location.search); if(q.get('q')!=='fullscreen') return href;
  var u=new URLSearchParams(href[0]==='?'?href.slice(1):href); u.set('q','fullscreen'); return '?'+u.toString(); }
(function(){ var a=$('lib'); if(a) a.href=keepFs('?'); })();
function library(idx){ app.hidden=true; $('libv').hidden=false; D.title='注音經文';
  $('libl').innerHTML=idx.books.map(function(b){ return '<li><a href="'+keepFs('?book='+encodeURIComponent(b.id))+'">'+esc(b.title)+(b.note?'<small>'+esc(b.note)+'</small>':'')+'</a></li>'; }).join(''); }
/* Book data: small books ship as one JSON; large books keep a tiny manifest + optional chunks, but the reader
   now fetches the complete book (books/<id>.full.json, falling back to all chunks in parallel) so pagination
   can run in memory and the total page count is known on first paint. Chunk files stay on the server unused. */
function posKey(id){ return 'reader.pos.'+id; }
function readPos(id){ try{ var j=JSON.parse(localStorage.getItem(posKey(id))||'null'); if(j&&(j.u!=null||j.s)) return j; }catch(e){} return null; }
function savePos(){ var b=st.book; if(!b||!b.id) return; var u=anchorNow(); if(u==null) return; try{ localStorage.setItem(posKey(b.id), JSON.stringify({u:u,t:Date.now()})); }catch(e){} }
var savePosT=0; function laterPos(){ clearTimeout(savePosT); savePosT=setTimeout(savePos,400); }
function findChunk(b,s){
  var ch=b&&b.chunks; if(!ch||!ch.length) return -1;
  var k=String(s==null?'':s).trim(); if(!k) return -1;
  if(/^[\d]+$/.test(k)){ var n=+k-1; return (n>=0&&n<ch.length)?n:-1; }
  for(var i=0;i<ch.length;i++){ var t=ch[i].title||''; if(t===k||t.indexOf(k)>=0||k.indexOf(t)>=0) return i;
    if(('卷'+k)===t||('卷第'+k)===t||t.replace(/第/g,'')===k.replace(/第/g,'')) return i; }
  return -1;
}
function pickStart(b){
  var q=new URLSearchParams(location.search), s=q.get('juan')||q.get('pin')||q.get('s'), u=q.get('u'), pos=readPos(b.id), ch=b.chunks||[];
  /* URL parameters beat a leftover saved place, so ?juan=5 / ?pin=13 / ?u= always open that section. */
  function unitChunk(n){ for(var i=0;i<ch.length;i++){ var c=ch[i]; if(n>=c.unitStart&&n<c.unitStart+c.unitCount) return {i:i,u:n}; } return null; }
  if(u!=null&&u!==''){ var n=+u; if(!isNaN(n)){ var r=unitChunk(n); if(r) return r; return {u:n}; } }
  if(s){ var i=findChunk(b,s); if(i>=0) return {i:i,s:s,u:ch[i]&&ch[i].unitStart}; }
  if(pos&&pos.u!=null){ var n=+pos.u; if(!isNaN(n)){ var r=unitChunk(n); if(r) return r; return {u:n}; } }
  if(pos&&pos.s){ var i=findChunk(b,pos.s); if(i>=0) return {i:i,s:pos.s,u:ch[i]&&ch[i].unitStart}; }
  return {i:0};
}
function numsKnown(){ return true; }  /* whole book is paginated in memory before first paint */
function markTiming(which){ var t=st.timing; if(!t) return; if(which==='first'&&t.first==null) t.first=performance.now(); if(which==='full'&&t.full==null) t.full=performance.now(); }
function headingAnchor(title){ for(var i=0;i<st.items.length;i++){ var it=st.items[i]; if(it.t!=='head'||!it.units||!it.units.length) continue; var t=it.units.map(function(u){return (u.cs||[]).map(function(x){return x[0];}).join('');}).join(''); if(t===title||t.indexOf(title)>=0||title.indexOf(t)>=0) return it.units[0].i; } return null; }
function gotoSection(s){ var a=headingAnchor(s); if(a!=null){ paginate(a); return Promise.resolve(a); } return Promise.resolve(null); }
function isProgBook(b){ return !!(b&&b.progressive&&b.chunks&&b.chunks.length); }
function loadChunks(b){
  return Promise.all(b.chunks.map(function(c){ return getJSON('books/'+c.file); })).then(function(chs){
    var blocks=[]; chs.forEach(function(ch){ (ch.blocks||[]).forEach(function(bl){ blocks.push(bl); }); });
    var out={}; Object.keys(b).forEach(function(k){ if(k!=='chunks'&&k!=='progressive') out[k]=b[k]; });
    out.id=b.id; out.title=b.title; out.title_zy=b.title_zy; out.short=b.short; out.translator=b.translator;
    out.blocks=blocks; out.chunks=b.chunks; return out;
  });
}
function loadBookData(b){
  if(b&&b.blocks&&b.blocks.length) return Promise.resolve(b);
  if(isProgBook(b)){
    return getJSON('books/'+b.id+'.full.json').then(function(full){
      if(!full||!full.blocks||!full.blocks.length) throw new Error('empty full');
      full.chunks=b.chunks; return full;
    }).catch(function(){ return loadChunks(b); });
  }
  return Promise.resolve(b);
}
function openBook(b, want){
  st.prog=null; st.timing={nav:performance.now(), first:null, full:null};
  window.__reader=st;
  return loadBookData(b).then(function(book){
    if(b&&b.chunks&&!book.chunks) book.chunks=b.chunks;
    st.book=book;
    D.title=book.title; $('bt').textContent=book.title;
    try{ var v=parseFloat(localStorage.getItem(sizeKey())); if(v>=-30&&v<=30) st.d=v; }catch(x){}
    st.items=buildItems(book,0,true);
    var anchor=null;
    if(want){
      if(want.u!=null&&!isNaN(+want.u)) anchor=+want.u;
      else if(want.s){ var a=headingAnchor(want.s); if(a!=null) anchor=a; else if(book.chunks&&want.i!=null&&book.chunks[want.i]) anchor=book.chunks[want.i].unitStart; }
    }
    paginate(anchor);
    markTiming('first'); markTiming('full');
    hook('book'); hook('layout');
    if(D.fonts&&D.fonts.ready) D.fonts.ready.then(function(){ if(st.book&&st.book.id===book.id) relayout(); });
  });
}
var id=new URLSearchParams(location.search).get('book');
getJSON('books/index.json').then(function(idx){
  if(!id){ library(idx); return; }
  var e=idx.books.filter(function(b){return b.id===id;})[0];
  if(!e){ library(idx); return; }
  return getJSON('books/'+(e.file||(e.id+'.json'))).then(function(b){ return openBook(b, pickStart(b)); });
}).catch(function(err){ D.body.insertAdjacentHTML('beforeend','<p style="position:fixed;top:40%;width:100%;text-align:center;font:16px system-ui">無法載入經文資料：'+esc(err.message)+'</p>'); });
})();
