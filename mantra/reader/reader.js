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
    if(bl.type==='nav'){ var nt=String(bl.title||(bl.lines&&bl.lines[0]&&bl.lines[0][0])||'').trim(); if(nt) it.push({t:'nav',title:nt,u:idx}); return; }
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
  var showTitle=(!st.prog||st.prog.loaded[0])&&(!st.chunk||st.chunk.i===0);   // 按卷載入：經名頁只在第一卷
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
    if(it.t==='nav'){ return; }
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
  if(pages.length && b.title && !lastSentIsTitle() && !(st.prog&&!st.prog.complete) && !(st.chunk&&st.chunk.i<st.chunk.n-1)){   // 按卷載入：經末經名只在最後一卷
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
/* 側邊卷品標示 (River 2026-12-15)：每頁外側頁邊（經名與頁碼之間）直排標出目前所在的卷／品／會。
   取該頁最後一個字之前（含）最近的卷、品、會、咒標題；沿用切卷選單的 tocEntries() 分類。沒有卷／品／會／咒標題的經不顯示。 */
function sideMarksFor(pi){
  var ents=(st.chunk&&st.chunk.carry||[]).concat(tocEntries()).filter(function(e){ return e.kind!=='nav'; });
  if(!ents.length) return null;
  function lastUnit(p){ var P=st.pages[p], m=null; if(!P) return null;
    (P.cols||[]).forEach(function(cl){ (cl.uid||[]).concat(cl.ui||[]).forEach(function(u){ if(u!=null&&u!==''&&isFinite(+u)&&+u>=0&&(m==null||+u>m)) m=+u; }); });
    return m; }
  var m=lastUnit(pi), q=pi;
  while(m==null&&q>0){ q--; m=lastUnit(q); }
  if(m==null) return null;
  var juan=null, sub=null, subKind=null;
  ents.forEach(function(e){ if(e.u>m) return;
    if(e.kind==='juan'){ juan=e.title; sub=null; subKind=null; }
    else { sub=e.title; subKind=e.kind; } });
  var out=[];
  if(juan) out.push(juan);
  if(sub){ var t=sub;
    if(subKind==='hui'){ var mh=/^第[一二三四五六七八九十百]+會/.exec(t); if(mh) t=mh[0]; }
    if(subKind==='pin'){ var bt=String((st.book&&st.book.title)||''); if(bt&&t.indexOf(bt)===0&&t.length>bt.length) t=t.slice(bt.length); }
    out.push(t); }
  return out.length?out:null;
}
function addSideMark(leaf, pi){
  var parts=sideMarksFor(pi); if(!parts) return;
  var side=leaf.querySelector('.side'); if(!side) return;
  var btn=D.createElement('button'); btn.type='button'; btn.className='sidemark';
  btn.setAttribute('aria-label','目前位置：'+parts.join('・')+'（開啟卷品選單）'); btn.title='開啟卷品選單';
  btn.innerHTML=parts.map(function(t,i){ return (i?'<span class="sm-sep">・</span>':'')+'<span class="sm-t">'+esc(t)+'</span>'; }).join('');
  side.appendChild(btn);
}
/* 太長或頁面太矮（如手機橫放）時逐級縮小，避免擠成兩排或被截掉 */
function fitSideMark(btn){
  btn.style.fontSize=''; btn.style.letterSpacing='';
  var fs=parseFloat(getComputedStyle(btn).fontSize)||11, n=0;
  function over(){ return btn.scrollWidth>btn.clientWidth+0.5 || btn.scrollHeight>btn.clientHeight+0.5; }
  while(over() && fs>6 && n<20){ fs-=0.5; n++; btn.style.fontSize=fs+'px'; if(fs<9) btn.style.letterSpacing='.02em'; }
}
function fillLeaf(pi, sideCls){
  var L=st.layout, b=st.book, P=st.pages[pi], leaf=leafSkeleton(sideCls);
  leaf.style.width=L.LW+'px';
  if(!P){ leaf.classList.add('blank'); return leaf; }
  leaf.dataset.p=pi;
  leaf.querySelector('.sn').textContent=b.short||b.title; leaf.querySelector('.pg').textContent=L.known?String(pi+1):'';
  addSideMark(leaf, pi);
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
  for(var q=sheet.querySelectorAll('.sidemark'), z=0; z<q.length; z++) fitSideMark(q[z]);   // 側邊卷品標示：掛上畫面後才量得到大小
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
function headingText(it){ return (it.units||[]).map(function(u){ return (u.cs||[]).map(function(x){return x[0];}).join(''); }).join(''); }
function isJuanTitle(t){ return /^卷/.test(t||''); }
function isPinTitle(t){ return /品/.test(t||'') && !isJuanTitle(t); }
function isHuiTitle(t){ return /^第[一二三四五六七八九十百千]+會/.test(t||''); }
function isZhouTitle(t){ return /(咒|呪)$/.test(t||'') && !isJuanTitle(t) && !isPinTitle(t); }
function tocKind(title, typ){
  if(typ==='nav') return 'nav';
  if(isJuanTitle(title)) return 'juan';
  if(isPinTitle(title)) return 'pin';
  if(isHuiTitle(title)) return 'hui';
  if(isZhouTitle(title)) return 'zhou';
  return null;
}
function pageOfUnit(uid){
  if(uid==null||!st.pages) return null;
  if(uid===-1) return 1;
  if(uid===-2){ for(var q=st.pages.length-1;q>=0;q--) if(st.pages[q].endTitle) return q+1; return st.pages.length||null; }
  for(var p=0;p<st.pages.length;p++){
    var P=st.pages[p];
    if(P.cols&&P.cols.some(function(cl){ return ((cl.uid||cl.ui||[]).indexOf(uid)>=0); })) return p+1;
  }
  return null;
}
function tocEntries(){
  var out=[];
  (st.items||[]).forEach(function(it){
    var title, kind, u;
    if(it.t==='nav'){
      title=it.title; kind=tocKind(title,'nav'); u=it.u;
    } else if(it.t==='head'&&it.units&&it.units.length){
      title=headingText(it); kind=tocKind(title,'head'); u=it.units[0].i;
    } else return;
    if(!title||!kind||u==null) return;
    out.push({kind:kind,title:title,u:u,page:pageOfUnit(u)});
  });
  return out;
}
/* First text unit on a sheet, from in-memory pages (works even if the sheet is still a placeholder). */
function anchorAt(si){
  if(si==null) si=st.cur;
  var per=(st.layout&&st.layout.per)||(st.spread?2:1);
  if(!st.pages||!st.pages.length) return null;
  var p0=Math.max(0,si)*per;
  for(var p=p0;p<p0+per && p<st.pages.length;p++){
    var P=st.pages[p];
    for(var c=0;c<(P.cols||[]).length;c++){
      var uid=P.cols[c].uid||P.cols[c].ui||[];
      if(uid.length && uid[0]!=null && uid[0]!=='') return {u:+uid[0],o:0};
    }
    if(P.title) return {u:-1,o:0};
    if(P.endTitle) return {u:-2,o:0};
  }
  return null;
}
function anchorNow(){ var a=anchorAt(st.cur); return a?a.u:null; }
function relayout(){ if(st.chunk&&st.chunk.busy&&st.chunk.pend){ paginate(st.chunk.pend.anchor); return; } paginate(anchorNow()); }
function later(){ clearTimeout(st.rt); st.rt=setTimeout(relayout,150); }
/* ---- paging ---- */
function label(){ var n=st.sheets.length, per=st.spread?2:1, el=$('pn');
  var ck=st.chunk, morePrev=!!(ck&&ck.i>0), moreNext=!!(ck&&ck.i<ck.n-1);
  $('pv').disabled=!n||(st.cur<=0&&!morePrev); $('nx').disabled=!n||(st.cur>=n-1&&!moreNext);
  var home=$('home'); if(home) home.disabled=!n||(st.cur<=0&&!morePrev);
  syncJumpMenu();
  if(!n){ el.textContent=''; return; }
  var a=st.cur*per+1, b=Math.min(st.pages.length,st.cur*per+per);
  var cur=(a===b?'第'+a+'頁':'第'+a+'・'+b+'頁');
  /* never show an estimate. total only when complete; mid-book island hides current numbers until the prefix from 1 is known */
  if(!st.prog||st.prog.complete){ el.textContent=cur+' ／ '+st.pages.length; return; }
  el.innerHTML='<span class="pcur"></span><span class="ptot is-pending" aria-hidden="true"></span>';
  el.querySelector('.pcur').textContent=numsKnown()?cur:''; }
window.__readerAPI={st:st,go:function(k,smooth){go(k,smooth);},relayout:function(){relayout();},gotoSection:function(s){return gotoSection(s);},
  ensureSheet:function(si){ensureSheet(si);},ensurePhrase:function(ph){ensurePhrase(ph);},sheetOfUnit:sheetOfUnit,
  goHome:function(){goHome();},tocEntries:tocEntries,pageOfUnit:pageOfUnit,
  openJump:function(){openJump(true);},closeJump:function(){closeJump();},
  rememberUnit:function(u,o){rememberUnit(u,o);},showChunk:function(i,o){return showChunk(i,o);},posKey:posKey,readPos:readPos,savePos:savePos};
function go(k,smooth){ var n=st.sheets.length; if(!n) return; k=Math.max(0,Math.min(n-1,k)); st.cur=k; ensureWindow(k); sc.scrollTo({top:st.sheets[k].offsetTop,behavior:smooth?'smooth':'auto'}); label(); laterPos(); }
function atLastSheet(){ return st.sheets.length>0 && st.cur>=st.sheets.length-1; }
function step(d){
  var ck=st.chunk;
  if(ck){
    if(ck.busy) return;
    if(d>0 && atLastSheet() && ck.i<ck.n-1){ showChunk(ck.i+1,{where:'start'}); return; }
    if(d<0 && st.cur<=0 && ck.i>0){ showChunk(ck.i-1,{where:'end'}); return; }
  }
  go(st.cur+d,true); }
/* 按卷載入：在本卷最後一張再往下捲（觸控上滑／滾輪／觸控板）→ 下一卷第一頁；在第一張再往上捲 → 上一卷最後一頁。
   換卷後有一小段冷卻，避免慣性捲動連續跳卷。 */
(function(){
  var ty=null, tLock=false, wAcc=0, wT=0;
  function cooling(){ var ck=st.chunk; return !ck||ck.busy||(ck.cool&&performance.now()<ck.cool); }
  function atTop(){ return sc.scrollTop<=2; }
  function atBottom(){ return sc.scrollTop+sc.clientHeight>=sc.scrollHeight-2; }
  sc.addEventListener('touchstart',function(e){ ty=(st.chunk&&e.touches.length===1)?e.touches[0].clientY:null; tLock=cooling(); },{passive:true});
  sc.addEventListener('touchend',function(e){
    if(ty==null||!st.chunk){ ty=null; return; }
    var y=e.changedTouches[0].clientY, dy=ty-y; ty=null;          // dy>0：手指往上滑＝往後翻
    if(tLock||cooling()) return;
    if(dy>40 && atLastSheet() && atBottom() && st.chunk.i<st.chunk.n-1) step(1);
    else if(dy<-40 && st.cur<=0 && atTop() && st.chunk.i>0) step(-1);
  },{passive:true});
  sc.addEventListener('wheel',function(e){
    if(!st.chunk||!e.deltaY) return;
    var now=performance.now(); if(now-wT>250) wAcc=0; wT=now;
    if(cooling()){ wAcc=0; return; }
    if(e.deltaY>0 && atLastSheet() && atBottom() && st.chunk.i<st.chunk.n-1){ wAcc=Math.max(0,wAcc)+e.deltaY; if(wAcc>60){ wAcc=0; step(1); } }
    else if(e.deltaY<0 && st.cur<=0 && atTop() && st.chunk.i>0){ wAcc=Math.min(0,wAcc)+e.deltaY; if(wAcc<-60){ wAcc=0; step(-1); } }
    else wAcc=0;
  },{passive:true});
})();
sc.addEventListener('scroll',function(){ closeJump(); if(st.sf) return; st.sf=requestAnimationFrame(function(){ st.sf=0; var y=sc.scrollTop+sc.clientHeight*.4,k=0; for(var i=0;i<st.sheets.length;i++){ if(st.sheets[i].offsetTop<=y) k=i; else break; } if(k!==st.cur){ st.cur=k; label(); laterPos(); } ensureWindow(k); }); },{passive:true});
$('pv').onclick=function(){step(-1);}; $('nx').onclick=function(){step(1);};
if($('home')) $('home').onclick=function(){ goHome(); };
if($('jbtn')) $('jbtn').onclick=function(e){ e.preventDefault(); e.stopPropagation(); openJump(); };
if($('jmenu')) $('jmenu').onclick=onJumpMenuClick;
sc.addEventListener('click',function(e){ var b=e.target.closest&&e.target.closest('.sidemark'); if(!b) return; e.preventDefault(); e.stopPropagation(); var m=$('jmenu'); openJump(m&&!m.hidden?false:true); });
if($('rtoast-from')) $('rtoast-from').onclick=function(){ goHome(); };
D.addEventListener('click',function(e){ var j=$('jump'); if(j&&!j.contains(e.target)) closeJump(); });
D.addEventListener('keydown',function(e){ if(e.key==='Escape'||e.key==='Esc') closeJump(); });
function onJumpReposition(){ var m=$('jmenu'); if(m&&!m.hidden) placeJumpMenu(); }
window.addEventListener('resize',onJumpReposition);
if(window.visualViewport) window.visualViewport.addEventListener('resize',onJumpReposition);
window.addEventListener('orientationchange',onJumpReposition);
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
function readPos(id){
  try{
    var j=JSON.parse(localStorage.getItem(posKey(id))||'null');
    if(!j||typeof j!=='object') return null;
    if(j.u!=null){ var n=+j.u; if(!isFinite(n)) return null; j.u=n; }
    if(j.o!=null){ var o=+j.o; j.o=(isFinite(o)&&o>=0)?o:0; } else j.o=0;
    if(j.u==null && !j.s) return null;
    return j;
  }catch(e){ return null; }
}
function unitKnown(n){
  if(n===-1||n===-2) return true;
  if(typeof n!=='number'||!isFinite(n)||n<0) return false;
  if(!st.items||!st.items.length) return true;
  for(var i=0;i<st.items.length;i++){ var us=st.items[i].units||[]; for(var j=0;j<us.length;j++) if(us[j].i===n) return true; }
  return false;
}
function savePos(){
  var b=st.book; if(!b||!b.id) return;
  var a=anchorAt(st.cur); if(!a||a.u==null) return;
  if(st.chunk&&st.chunk.busy) return;
  var j={u:a.u,o:a.o||0,t:Date.now()}; if(st.chunk) j.c=st.chunk.i;
  try{ localStorage.setItem(posKey(b.id), JSON.stringify(j)); }catch(e){}
}
function rememberUnit(u,o){
  var b=st.book; if(!b||!b.id||u==null||!isFinite(+u)) return;
  var j={u:+u,o:+o||0,t:Date.now()};
  if(st.chunk){ var ci=chunkOfUnit(b.chunks,+u); if(ci>=0) j.c=ci; else if(+u===-1) j.c=0; else j.c=st.chunk.i; }
  try{ localStorage.setItem(posKey(b.id), JSON.stringify(j)); }catch(e){}
}
var savePosT=0; function laterPos(){ clearTimeout(savePosT); savePosT=setTimeout(savePos,400); }
function flushPos(){ clearTimeout(savePosT); savePos(); }
D.addEventListener('visibilitychange',function(){ if(D.hidden) flushPos(); });
window.addEventListener('pagehide',flushPos);

function hideResumeToast(){ var el=$('rtoast'); if(!el) return; el.hidden=true; if(st.toastT){ clearTimeout(st.toastT); st.toastT=0; } }
function showResumeToast(page){
  var el=$('rtoast'), msg=$('rtoast-msg'); if(!el||!msg) return;
  msg.textContent='已接續上次閱讀（第'+(page||1)+'頁）';
  el.hidden=false;
  if(st.toastT) clearTimeout(st.toastT);
  st.toastT=setTimeout(hideResumeToast,7000);
}
function goHome(){ closeJump(); hideResumeToast(); if(st.chunk&&st.chunk.i>0){ showChunk(0,{where:'start'}); return; } go(0,false); }

var JUMP_MARGIN=8;
function clearJumpPos(){
  var box=$('jmenu'); if(!box) return;
  box.style.position=''; box.style.left=''; box.style.right=''; box.style.top='';
  box.style.bottom=''; box.style.transform=''; box.style.maxWidth=''; box.style.maxHeight=''; box.style.width='';
}
function closeJump(){ var m=$('jmenu'), b=$('jbtn'); if(m){ m.hidden=true; clearJumpPos(); } if(b) b.setAttribute('aria-expanded','false'); }
/* Keep the 卷／品 menu fully inside the viewport (≥8px on every side), at 360 / 390 / desktop. */
function placeJumpMenu(){
  var box=$('jmenu'), jump=$('jump'); if(!box||box.hidden||!jump) return;
  var margin=JUMP_MARGIN, vw=window.innerWidth, vh=window.innerHeight;
  box.style.position='fixed'; box.style.transform='none'; box.style.right='auto'; box.style.bottom='auto';
  box.style.left='0'; box.style.top='0'; box.style.width='';
  box.style.maxWidth=(vw-2*margin)+'px';
  box.style.maxHeight=Math.min(Math.round(vh*0.6),420,vh-2*margin)+'px';
  var br=box.getBoundingClientRect(), jr=jump.getBoundingClientRect();
  var w=Math.min(br.width, vw-2*margin), h=Math.min(br.height, vh-2*margin);
  var left=jr.left;
  if(left+w>vw-margin) left=vw-margin-w;
  if(left<margin) left=margin;
  var top=jr.top-h-8;
  if(top<margin){
    var avail=jr.top-margin-8;
    if(avail>=80){ box.style.maxHeight=Math.max(80,avail)+'px'; br=box.getBoundingClientRect(); h=Math.min(br.height,avail); }
    top=jr.top-h-8;
    if(top<margin) top=margin;
  }
  if(top+h>vh-margin){ box.style.maxHeight=Math.max(80,vh-margin-top)+'px'; }
  box.style.left=Math.round(left)+'px';
  box.style.top=Math.round(top)+'px';
}
function syncJumpMenu(){
  var box=$('jmenu'), btn=$('jbtn'), wrap=$('jump'); if(!box) return;
  var entries=st.chunk?chunkMenuEntries():tocEntries();
  if(wrap) wrap.classList.toggle('has-toc', entries.length>0);
  if(!entries.length){ if(btn) btn.hidden=true; box.hidden=true; box.innerHTML=''; return; }
  if(btn) btn.hidden=false;
  var wasOpen=!box.hidden;
  var h='<button type="button" role="menuitem" class="jm-home" data-go="home">回第1頁<span>第1頁</span></button>';
  entries.forEach(function(e){
    var nest=(e.kind==='hui'||e.kind==='zhou'||e.kind==='nav')?' jm-sub':'';
    var cur=(e.cur?' aria-current="true" style="background:#f3e9da"':'');
    h+='<button type="button" role="menuitem" class="jm-'+e.kind+nest+'"'+(e.chunk!=null?' data-c="'+e.chunk+'"':'')+' data-u="'+(e.u!=null?e.u:'')+'"'+cur+'>'+esc(e.title)+'<span>'+(e.page!=null?('第'+e.page+'頁'):'')+'</span></button>';
  });
  box.innerHTML=h;
  if(!wasOpen) box.hidden=true;
  else placeJumpMenu();
}
function openJump(force){
  var box=$('jmenu'), btn=$('jbtn'); if(!box||!btn||btn.hidden) return;
  syncJumpMenu();
  var open=force===true?true:(box.hidden);
  box.hidden=!open; btn.setAttribute('aria-expanded',open?'true':'false');
  if(open){ requestAnimationFrame(function(){ placeJumpMenu(); }); } else clearJumpPos();
}
function onJumpMenuClick(e){
  var b=e.target.closest('button'); if(!b) return;
  if(b.getAttribute('data-go')==='home'){ goHome(); return; }
  var u=b.getAttribute('data-u'), dc=b.getAttribute('data-c');
  if(st.chunk && dc!=null){
    closeJump(); hideResumeToast();
    var ci=+dc;
    if(ci===st.chunk.i){ var kk=(u!=null&&u!=='')?sheetOfUnit(+u):-1; go(kk>=0?kk:0,false); }
    else showChunk(ci,(u!=null&&u!=='')?{where:'unit',u:+u}:{where:'start'});
    return;
  }
  if(u==null||u==='') return;
  closeJump(); hideResumeToast();
  if(st.chunk){ jumpToUnit(+u); return; }
  var k=sheetOfUnit(+u); if(k>=0) go(k,false);
}
function findChunk(b,s){
  var ch=b&&b.chunks; if(!ch||!ch.length) return -1;
  var k=String(s==null?'':s).trim(); if(!k) return -1;
  if(/^[\d]+$/.test(k)){ var n=+k-1; return (n>=0&&n<ch.length)?n:-1; }
  for(var i=0;i<ch.length;i++){ var t=ch[i].title||''; if(t===k||t.indexOf(k)>=0||k.indexOf(t)>=0) return i;
    if(('卷'+k)===t||('卷第'+k)===t||t.replace(/第/g,'')===k.replace(/第/g,'')) return i; }
  return -1;
}
function pickStart(b){
  var q=new URLSearchParams(location.search), s=q.get('juan')||q.get('pin')||q.get('s'), u=q.get('u'), page=q.get('page'), pos=readPos(b.id), ch=b.chunks||[];
  /* URL parameters beat a leftover saved place, so ?juan=5 / ?pin=13 / ?u= / ?page= always open that section. */
  function unitChunk(n){ for(var i=0;i<ch.length;i++){ var c=ch[i]; if(n>=c.unitStart&&n<c.unitStart+c.unitCount) return {i:i,u:n}; } return null; }
  if(u!=null&&u!==''){ var n=+u; if(!isNaN(n)){ var r=unitChunk(n); if(r){ r.fromUrl=true; return r; } return {u:n,fromUrl:true}; } }
  if(s){ var i=findChunk(b,s); if(i>=0) return {i:i,s:s,u:ch[i]&&ch[i].unitStart,fromUrl:true}; return {s:s,fromUrl:true}; }
  if(page!=null&&page!==''){ var n=+page; if(!isNaN(n)&&n>=1) return {page:n,fromUrl:true}; }
  if(pos&&pos.u!=null){ var n=+pos.u; if(!isNaN(n)){ var r=unitChunk(n);
    if(!r && (n===-1||n===-2) && pos.c!=null && ch[+pos.c]) r={i:+pos.c,u:n};
    if(!r && n===-2 && ch.length) r={i:ch.length-1,u:n};
    if(r){ r.restored=true; r.o=pos.o||0; return r; } return {u:n,o:pos.o||0,restored:true}; } }
  if(pos&&pos.s){ var i=findChunk(b,pos.s); if(i>=0) return {i:i,s:pos.s,u:ch[i]&&ch[i].unitStart,restored:true}; }
  return {i:0};
}
function numsKnown(){ return true; }  /* whole book is paginated in memory before first paint */
function markTiming(which){ var t=st.timing; if(!t) return; if(which==='first'&&t.first==null) t.first=performance.now(); if(which==='full'&&t.full==null) t.full=performance.now(); }
function headingAnchor(title){
  var k=String(title||'').trim(); if(!k) return null;
  for(var i=0;i<st.items.length;i++){
    var it=st.items[i], t='', u=null;
    if(it.t==='nav'){ t=it.title||''; u=it.u; }
    else if(it.t==='head'&&it.units&&it.units.length){ t=it.units.map(function(un){return (un.cs||[]).map(function(x){return x[0];}).join('');}).join(''); u=it.units[0].i; }
    else continue;
    if(t===k||t.indexOf(k)>=0||k.indexOf(t)>=0) return u;
  }
  return null;
}
function gotoSection(s){ var a=headingAnchor(s); if(a!=null){ paginate(a); return Promise.resolve(a); }
  if(st.chunk){ var ck=st.chunk; return findHeadingInChunks(s).then(function(r){ if(!r) return null; if(r.c===ck.i){ var k=sheetOfUnit(r.u); if(k>=0) go(k,false); } else showChunk(r.c,{where:'unit',u:r.u}); return r.u; }); }
  return Promise.resolve(null); }

/* ---- 按卷載入 (2026-12-20)：分卷的大部經（chunks > 1）一次只抓、只排目前這一卷 ----
   開書只抓清單 books/<id>.json 與目標卷 books/<id>/NN.json，不抓 <id>.full.json，也不平行抓全部卷。
   抓過的卷留在記憶體；顯示後在背景預抓下一卷（只抓 JSON，不排版）。
   本卷最後一頁再往後 → 下一卷第一頁；本卷第一頁再往前 → 上一卷最後一頁。
   單元編號 u 仍是全書連續編號（= 該卷 unitStart + 卷內序號），所以舊的閱讀位置與 ?u= 都能沿用。 */
function isChunkedBook(b){ return !!(b&&b.progressive&&b.chunks&&b.chunks.length>1); }
function chunkOfUnit(ch,n){
  if(!ch||!ch.length||n==null||!isFinite(n)||n<0) return -1;
  for(var i=0;i<ch.length;i++){ var c=ch[i]; if(c.unitStart==null) continue; if(n>=c.unitStart&&n<c.unitStart+(c.unitCount||0)) return i; }
  var last=ch[ch.length-1]; if(last.unitStart!=null && n>=last.unitStart) return ch.length-1;
  return -1;
}
function fetchChunk(i){
  var ck=st.chunk; if(i<0||i>=ck.n) return Promise.reject(new Error('no chunk '+i));
  if(ck.cache[i]) return ck.cache[i];
  var pr=getJSON('books/'+ck.chunks[i].file).catch(function(e){ delete ck.cache[i]; throw e; });
  ck.cache[i]=pr; return pr;
}
function prefetchNext(i){
  var ck=st.chunk; if(!ck||i+1>=ck.n||ck.cache[i+1]) return;
  var run=function(){ if(st.chunk===ck) fetchChunk(i+1).catch(function(){}); };
  if(window.requestIdleCallback) requestIdleCallback(run,{timeout:3000}); else setTimeout(run,800);
}
/* headings of earlier volumes (卷／品／會／咒), so a volume that starts mid-品 still gets the right side label */
/* 本卷開頭、第一個卷／品／會／咒標題之前若沒有內文，側邊標示只看本卷就夠，不必抓前面的卷。 */
function chunkSelfSufficient(d){
  var bl=(d&&d.blocks)||[];
  for(var q=0;q<bl.length;q++){
    var b=bl[q];
    if(b.type==='section') continue;
    if(b.type==='nav') continue;
    if(b.type==='heading'){ var t=(b.lines&&b.lines[0]&&b.lines[0][0])||''; var k=tocKind(t,'head'); if(k&&k!=='nav') return true; continue; }
    return false;   // text before any 卷／品／會／咒 heading
  }
  return false;
}
function carryHeadings(upto, cur){
  var ck=st.chunk, jobs=[];
  if(upto<=0 || chunkSelfSufficient(cur)) return Promise.resolve([]);
  for(var j=0;j<upto;j++) (function(j){ jobs.push(fetchChunk(j).then(function(d){ return {j:j,d:d}; },function(){ return null; })); })(j);
  return Promise.all(jobs).then(function(rs){
    var out=[];
    rs.forEach(function(r){ if(!r) return;
      var its=buildItems({blocks:r.d.blocks||[]}, ck.chunks[r.j].unitStart||0, r.j===0);
      its.forEach(function(it){
        var title, kind, u;
        if(it.t==='nav'){ title=it.title; kind=tocKind(title,'nav'); u=it.u; }
        else if(it.t==='head'&&it.units&&it.units.length){ title=headingText(it); kind=tocKind(title,'head'); u=it.units[0].i; }
        else return;
        if(!title||!kind||kind==='nav'||u==null) return;
        out.push({kind:kind,title:title,u:u,page:null});
      });
    });
    return out;
  });
}
function chunkBookObj(i,d){
  var ck=st.chunk, m=ck.manifest, out={};
  Object.keys(m).forEach(function(k){ if(k!=='chunks'&&k!=='progressive') out[k]=m[k]; });
  if(d.title_zy&&!out.title_zy) out.title_zy=d.title_zy;
  out.blocks=d.blocks||[]; out.chunks=m.chunks; return out;
}
/* where: 'start' | 'end' | 'unit' (u) | 'heading' (s) | 'page' (page, 1-based page inside the volume) */
function showChunk(i,opt){
  var ck=st.chunk; opt=opt||{};
  i=Math.max(0,Math.min(ck.n-1,i|0));
  var tok=++ck.tok; ck.busy=true;
  var pendAnchor=opt.where==='end'?null:(opt.where==='unit'?opt.u:null);
  ck.pend={anchor:pendAnchor};
  var firstShow=!ck.shown;
  return fetchChunk(i).then(function(d0){ return carryHeadings(i, d0).then(function(c0){ return [d0, c0]; }); }).then(function(res){
    if(st.chunk!==ck||tok!==ck.tok) return;
    var d=res[0];
    ck.carry=res[1]; ck.i=i;
    var book=chunkBookObj(i,d);
    st.book=book;
    D.title=book.title; $('bt').textContent=book.title;
    if(firstShow){ try{ var v=parseFloat(localStorage.getItem(sizeKey())); if(v>=-30&&v<=30) st.d=v; }catch(x){} }
    st.items=buildItems(book, ck.chunks[i].unitStart||0, i===0);
    var anchor=null;
    if(opt.where==='unit'&&opt.u!=null) anchor=+opt.u;
    else if(opt.where==='heading'){ var a=headingAnchor(opt.s); anchor=(a!=null)?a:null; }
    if(opt.where==='end'){
      // land on the last sheet: anchor on a unit of the last sheet
      paginate(null); go(st.sheets.length-1,false);
    } else {
      paginate(anchor);
      if(opt.where==='page'&&opt.page!=null&&st.pages&&st.pages.length){
        var per=(st.layout&&st.layout.per)||1, pi=Math.max(0,Math.min(st.pages.length-1,+opt.page-1));
        go(Math.floor(pi/per),false);
      } else if(anchor==null) go(0,false);
    }
    ck.busy=false; ck.pend=null; ck.shown=true; ck.cool=performance.now()+700;
    label();
    if(opt.restored && anchor!=null && (st.cur>0||i>0)) showResumeToast(pageOfUnit(anchor)||(st.cur*((st.layout&&st.layout.per)||1)+1));
    else if(!opt.keepToast) hideResumeToast();
    syncJumpMenu();
    if(firstShow){ markTiming('first'); markTiming('full'); hook('book'); }
    else hook('book');
    hook('layout');
    laterPos();
    prefetchNext(i);
    if(firstShow && D.fonts&&D.fonts.ready) D.fonts.ready.then(function(){
      if(st.chunk===ck && ck.i===i && !ck.busy){
        relayout();
        if(opt.where==='end') go(st.sheets.length-1,false);
        if(opt.where==='page'&&opt.page!=null&&st.pages&&st.pages.length){ var per=(st.layout&&st.layout.per)||1; go(Math.floor(Math.max(0,Math.min(st.pages.length-1,+opt.page-1))/per),false); }
        if(opt.restored && anchor!=null && (st.cur>0||i>0)){ var pg=pageOfUnit(anchor); if(pg) showResumeToast(pg); }
        syncJumpMenu();
      }
    });
  }).catch(function(err){
    if(st.chunk===ck){ ck.busy=false; ck.pend=null; }
    throw err;
  });
}
/* heading title -> {c,u}; searches loaded volume first, then the other volumes one by one (only when a ?s=/?pin= needs it) */
function findHeadingInChunks(s){
  var ck=st.chunk, k=String(s||'').trim();
  function scan(i){
    return fetchChunk(i).then(function(d){
      var its=buildItems({blocks:d.blocks||[]}, ck.chunks[i].unitStart||0, i===0);
      for(var q=0;q<its.length;q++){
        var it=its[q], t='', u=null;
        if(it.t==='nav'){ t=it.title||''; u=it.u; }
        else if(it.t==='head'&&it.units&&it.units.length){ t=headingText(it); u=it.units[0].i; }
        else continue;
        if(t&&(t===k||t.indexOf(k)>=0||k.indexOf(t)>=0)) return {c:i,u:u};
      }
      return null;
    });
  }
  var order=[ck.i]; for(var i=0;i<ck.n;i++) if(i!==ck.i) order.push(i);
  var p=Promise.resolve(null);
  order.forEach(function(i){ p=p.then(function(r){ return r||scan(i).catch(function(){ return null; }); }); });
  return p;
}
function jumpToUnit(u){
  var ck=st.chunk; if(!ck) return;
  var k=sheetOfUnit(u); if(k>=0){ go(k,false); return; }
  var ci=chunkOfUnit(ck.chunks,u);
  if(ci>=0 && ci!==ck.i) showChunk(ci,{where:'unit',u:u});
}
function chunkMenuEntries(){
  var ck=st.chunk, out=[], cur=tocEntries(), ct=String(ck.chunks[ck.i].title||'');
  var curStart=ck.chunks[ck.i].unitStart;
  ck.chunks.forEach(function(c,j){
    var kind=tocKind(c.title,'head')||'juan';
    var own=null;
    if(j===ck.i){ for(var q=0;q<cur.length;q++) if(cur[q].title===c.title){ own=cur[q]; break; } }
    out.push({kind:kind,title:c.title,u:own?own.u:(c.unitStart!=null?c.unitStart:null),page:own?own.page:null,chunk:j,cur:j===ck.i});
    if(j===ck.i){
      cur.forEach(function(e){
        if(e.title===c.title && e===own) return;       // the volume's own heading is the volume row itself
        var x={}; for(var kk in e) x[kk]=e[kk];
        if(x.kind==='juan') x.kind='juan';
        out.push(x);
      });
    }
  });
  return out;
}
function openChunkedBook(b, want){
  st.prog=null; st.timing={nav:performance.now(), first:null, full:null};
  window.__reader=st;
  var ck=st.chunk={manifest:b, chunks:b.chunks, n:b.chunks.length, i:0, cache:{}, carry:[], tok:0, busy:false, shown:false, cool:0, pend:null};
  want=want||{i:0};
  var i=(want.i!=null&&b.chunks[want.i])?want.i:0;
  if(want.u!=null&&!isNaN(+want.u)){ var cu=chunkOfUnit(b.chunks,+want.u); if(cu>=0) i=cu; else if(+want.u===-2) i=ck.n-1; else if(+want.u===-1) i=0; }
  var opt;
  if(want.page!=null&&want.fromUrl){
    // ?page=N：視為該卷（或第一卷）內的第 N 頁；若另有 ?juan= 則以該卷為準
    opt={where:'page',page:+want.page};
  } else if(want.u!=null&&!isNaN(+want.u)&&+want.u>=0){
    opt={where:'unit',u:+want.u,restored:!!want.restored};
  } else if(want.u===-2 || +want.u===-2){
    opt={where:'end',restored:!!want.restored};
  } else if(want.s && want.i==null){
    opt={where:'heading',s:want.s};
  } else if(want.s){
    opt={where:'heading',s:want.s};
  } else opt={where:'start'};
  if(want.s && want.fromUrl){
    // ?juan=/?pin=/?s=：先用清單的卷名比對；比不到（例如法華經的品名）就逐卷找標題
    var fi=findChunk(b,want.s);
    if(fi>=0) return showChunk(fi,{where:'start'});
    return showChunk(0,{where:'start'}).then(function(){
      return findHeadingInChunks(want.s).then(function(r){
        if(!r) return;
        if(r.c===ck.i){ var k=sheetOfUnit(r.u); if(k>=0) go(k,false); }
        else return showChunk(r.c,{where:'unit',u:r.u});
      });
    });
  }
  return showChunk(i,opt);
}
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
      full.chunks=b.chunks; if(b.hasNotes===true) full.hasNotes=true; return full;
    }).catch(function(){ return loadChunks(b); });
  }
  return Promise.resolve(b);
}
function openBook(b, want){
  st.prog=null; st.timing={nav:performance.now(), first:null, full:null};
  window.__reader=st;
  if(isChunkedBook(b) && !(b.blocks&&b.blocks.length)) return openChunkedBook(b, want);
  st.chunk=null;
  return loadBookData(b).then(function(book){
    if(b&&b.chunks&&!book.chunks) book.chunks=b.chunks;
    st.book=book;
    D.title=book.title; $('bt').textContent=book.title;
    try{ var v=parseFloat(localStorage.getItem(sizeKey())); if(v>=-30&&v<=30) st.d=v; }catch(x){}
    st.items=buildItems(book,0,true);
    var anchor=null, restored=false, pageQ=null;
    if(want){
      if(want.page!=null&&want.fromUrl) pageQ=+want.page;
      else if(want.u!=null&&!isNaN(+want.u)){
        if(!want.restored||unitKnown(+want.u)){ anchor=+want.u; restored=!!want.restored; }
      } else if(want.s){ var a=headingAnchor(want.s); if(a!=null) anchor=a; else if(book.chunks&&want.i!=null&&book.chunks[want.i]) anchor=book.chunks[want.i].unitStart; }
    }
    paginate(anchor);
    if(pageQ!=null && !isNaN(pageQ) && st.pages&&st.pages.length){
      var pi=Math.max(0,Math.min(st.pages.length-1,pageQ-1));
      go(Math.floor(pi/((st.layout&&st.layout.per)||1)), false);
      restored=false;
    }
    if(restored && anchor!=null && st.cur>0) showResumeToast(pageOfUnit(anchor)|| (st.cur*((st.layout&&st.layout.per)||1)+1));
    else hideResumeToast();
    syncJumpMenu();
    markTiming('first'); markTiming('full');
    hook('book'); hook('layout');
    if(D.fonts&&D.fonts.ready) D.fonts.ready.then(function(){
      if(st.book&&st.book.id===book.id){
        relayout();
        if(restored && st.cur>0){ var pg=pageOfUnit(anchor); if(pg) showResumeToast(pg); }
        syncJumpMenu();
      }
    });
  });
}
var id=new URLSearchParams(location.search).get('book');
getJSON('books/index.json').then(function(idx){
  if(!id){ library(idx); return; }
  var e=idx.books.filter(function(b){return b.id===id;})[0];
  if(!e){ library(idx); return; }
  return getJSON('books/'+(e.file||(e.id+'.json'))).then(function(b){ return openBook(b, pickStart(b)); });
}).catch(function(err){ D.body.insertAdjacentHTML('beforeend','<p style="position:fixed;top:40%;width:100%;text-align:center;font:16px system-ui">無法載入經文資料：'+esc(err.message)+'</p>'); });
/* ---- 註釋（River 2026-12-21）：只有書籍檔標了 "hasNotes": true 的經（目前只有《金剛經》）才載入 books/<id>.notes.json。
   點詞彈窗：經文中的名相加細點線（背景畫在 .h 上，不改字格大小與注音位置），點一下看詞解；
   工具列「註」：顯示目前這一頁所在的小段（一問一答）白話大意，並標出傳統三十二分分名。沒有註釋的經完全不載入、不改畫面。 ---- */
(function(){
  var N={data:null,bookId:null,on:true,occ:null,byTerm:null,cells:null,sheetSec:0,termReturn:false,lastFocus:null};
  var MARK_KEY='reader.notes.marks';
  try{ N.on=localStorage.getItem(MARK_KEY)!=='0'; }catch(e){}
  var btn=null, pop=null, sheet=null, back=null;
  /* 預覽（2026-12-24）：註釋改成插在目前這一屏與下一屏之間的一屏，不再用 #ntsheet 對話框 */
  var ins=null, insOpen=false, insAt=-1, insView=false;

  function curUnitStart(){
    var ck=st.chunk;
    return (ck&&ck.chunks&&ck.chunks[ck.i])?(ck.chunks[ck.i].unitStart||0):0;
  }
  function unitsOfBook(b, startIdx){
    var units=[], idx=startIdx||0;
    (b.blocks||[]).forEach(function(bl){
      if(bl.type==='section'||bl.type==='nav') return;
      (bl.lines||[]).forEach(function(ln){ toUnits(ln[0],ln[1]).forEach(function(u){ units.push({i:idx++,cs:u.cs}); }); });
    });
    return units;
  }
  function buildIndex(b, startIdx){
    var units=unitsOfBook(b, startIdx), text='', map=[], cellOf={};
    units.forEach(function(u){ u.cs.forEach(function(x,k){ text+=x[0]; for(var z=0;z<x[0].length;z++) map.push([u.i,k]); }); cellOf[u.i]=u.cs.map(function(x){return x[0];}); });
    var terms=(N.data.terms||[]).slice().sort(function(a,b){ return b.term.length-a.term.length; });
    var taken=new Uint8Array(text.length), occ=[], cells={};
    terms.forEach(function(t){
      var w=t.term; if(!w) return; var p=0;
      while((p=text.indexOf(w,p))>=0){
        var free=true; for(var k=0;k<w.length;k++) if(taken[p+k]){ free=false; break; }
        if(free){
          var id=occ.length; occ.push({term:w,start:p,end:p+w.length});
          for(var k2=0;k2<w.length;k2++){ taken[p+k2]=1; var m=map[p+k2]; (cells[m[0]]=cells[m[0]]||{})[m[1]]=id; }
        }
        p+=1;
      }
    });
    N.occ=occ; N.cells=cells; N.text=text;
  }
  function termInfo(w){ var a=N.data.terms||[]; for(var i=0;i<a.length;i++) if(a[i].term===w) return a[i]; return null; }

  function markDOM(){
    if(!N.data||!st.book||st.book.id!==N.bookId) return;
    var us=sc.querySelectorAll('.u[data-i]');
    for(var q=0;q<us.length;q++){
      var el=us[q], m=N.cells[el.getAttribute('data-i')]; if(!m) continue;
      var cs=el.children, ci=0;
      for(var c=0;c<cs.length;c++){
        if(!cs[c].classList.contains('c')) continue;
        var id=m[ci]; ci++;
        if(id!=null && cs[c].getAttribute('data-nt')==null){ cs[c].setAttribute('data-nt',id); cs[c].classList.add('nt'); }
      }
    }
  }
  function applyMarks(){ R.classList.toggle('notes-marks', !!(N.data&&N.on)); if(N.data&&N.on) markDOM(); }

  function ensureUI(){
    if(btn) return;
    btn=D.createElement('button'); btn.type='button'; btn.id='ntbtn'; btn.hidden=true;
    btn.textContent='註'; btn.title='本頁註釋'; btn.setAttribute('aria-label','本頁註釋'); btn.setAttribute('aria-haspopup','dialog');
    var g=$('fp')&&$('fp').parentNode; if(g&&g.parentNode===$('bar')) g.parentNode.insertBefore(btn,g.nextSibling); else $('bar').appendChild(btn);
    btn.onclick=function(e){ e.stopPropagation(); if(insertOpen()&&onInsertScreen()) closeSheet(); else openSection(); };
    btn.setAttribute('aria-haspopup','false');

    back=D.createElement('div'); back.id='ntback'; back.hidden=true; D.body.appendChild(back);
    pop=D.createElement('div'); pop.id='ntpop'; pop.hidden=true; pop.setAttribute('role','dialog'); pop.setAttribute('aria-label','詞彙解釋'); D.body.appendChild(pop);
    sheet=D.createElement('div'); sheet.id='ntsheet'; sheet.hidden=true; sheet.setAttribute('role','dialog'); sheet.setAttribute('aria-modal','true'); sheet.setAttribute('aria-label','本頁註釋'); D.body.appendChild(sheet);

    back.addEventListener('click',function(){ var keep=insertOpen(); if(pop) pop.hidden=true; back.hidden=true; N.termReturn=false; if(keep&&insView) scrollToInsert(false); });
    pop.addEventListener('click',function(e){ var b=e.target.closest('button'); if(!b) return;
      if(b.classList.contains('nt-x')){ if(N.termReturn){ N.termReturn=false; pop.hidden=true; back.hidden=true; if(insertOpen()&&insView) scrollToInsert(false); } else { var keep=insertOpen(); pop.hidden=true; back.hidden=true; N.termReturn=false; if(keep&&insView) scrollToInsert(false); } }
      else if(b.classList.contains('nt-back')){ N.termReturn=false; pop.hidden=true; back.hidden=true; if(insertOpen()&&insView) scrollToInsert(false); } });
    insClick=function(e){ var b=e.target.closest('button'); if(!b) return;
      if(b.classList.contains('nt-x')) closeSheet();
      else if(b.classList.contains('nt-prev')) showSection(N.sheetSec-1);
      else if(b.classList.contains('nt-next')) showSection(N.sheetSec+1);
      else if(b.classList.contains('nt-toggle')){ N.on=!N.on; try{ localStorage.setItem(MARK_KEY,N.on?'1':'0'); }catch(x){} applyMarks(); updateToggle(); }
      else if(b.classList.contains('nt-chip')){ openTermByName(b.getAttribute('data-term'), true); }
      else if(b.classList.contains('nt-fig')){ openFig(b.getAttribute('data-fig'), b.getAttribute('data-sec')); }
      else if(b.classList.contains('nt-figsw')){ e.preventDefault(); e.stopPropagation(); figSwitch(b.getAttribute('data-fig'), +b.getAttribute('data-d')); } };
    D.addEventListener('keydown',function(e){ if((e.key==='Escape'||e.key==='Esc')&&((pop&&!pop.hidden)||insertOpen())) closeSheet(); });
    // 點詞：在捕獲階段攔截，避免觸發 tts.js 的「點字朗讀」
    sc.addEventListener('click',function(e){
      if(!N.data||!N.on||st.book&&st.book.id!==N.bookId) return;
      var c=e.target.closest&&e.target.closest('.c.nt'); if(!c) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      var o=N.occ[+c.getAttribute('data-nt')]; if(o) openTermByName(o.term,false);
    },true);
  }
  var insClick=null;
  function insertOpen(){ return !!(insOpen&&ins&&ins.isConnected); }
  /* 插頁：一個和經文屏一樣高的 .sheet，放在目前這一屏（st.sheets[k]）後面、下一屏前面的分隔線之前 */
  function makeInsert(){
    if(ins) return ins;
    ins=D.createElement('div'); ins.className='sheet nt-insert'; ins.setAttribute('role','region'); ins.setAttribute('aria-label','本屏註釋');
    ins.innerHTML='<div class="nt-page" id="ntinsert"></div>';
    ins.addEventListener('click',function(e){ if(insClick) insClick(e); });
    /* 插頁裡上下捲動時，不要讓閱讀區跟著翻屏 */
    ins.addEventListener('wheel',function(e){ e.stopPropagation(); },{passive:true});
    ins.addEventListener('touchstart',function(e){ e.stopPropagation(); },{passive:true});
    ins.addEventListener('touchend',function(e){ e.stopPropagation(); },{passive:true});
    return ins;
  }
  function placeInsert(k){
    var base=st.sheets[k]; if(!base) return false;
    makeInsert();
    ins.style.height=base.style.height||(st.layout&&st.layout.H?st.layout.H+'px':'');
    if(base.nextSibling!==ins) base.parentNode.insertBefore(ins, base.nextSibling);
    insAt=k; return true;
  }
  function scrollToInsert(smooth){ if(insertOpen()) sc.scrollTo({top:ins.offsetTop,behavior:smooth?'smooth':'auto'}); }
  function removeInsert(){ if(ins&&ins.parentNode) ins.parentNode.removeChild(ins); insOpen=false; insView=false; }
  function closeAll(){ closeFig(); if(pop) pop.hidden=true; if(sheet) sheet.hidden=true; if(back) back.hidden=true; N.termReturn=false; removeInsert(); }
  function closeSheet(){
    var was=insertOpen(), k=insAt;
    closeAll();
    if(was&&st.sheets[k]){ st.cur=k; ensureWindow(k); sc.scrollTo({top:st.sheets[k].offsetTop,behavior:'smooth'}); label(); laterPos(); }
    if(btn) btn.focus({preventScroll:true});
  }

  function termHTML(w){
    var t=termInfo(w)||{term:w,brief:'',context:''};
    return '<div class="nt-hd">'+(N.termReturn?'<button type="button" class="nt-back" aria-label="回到本頁註釋">‹ 返回</button>':'<span></span>')+'<button type="button" class="nt-x" aria-label="關閉">✕</button></div>'+
      '<div class="nt-term">'+esc(t.term)+(t.reading?'<span class="nt-rd">'+esc(t.reading)+'</span>':'')+'</div>'+
      '<p class="nt-brief">'+esc(t.brief)+'</p>'+
      (t.context?'<p class="nt-ctx"><span>經中脈絡</span>'+esc(t.context)+'</p>':'');
  }
  function openTermByName(w,fromSheet){
    ensureUI();
    N.termReturn=!!fromSheet;
    sheet.hidden=true;
    pop.innerHTML=termHTML(w); pop.hidden=false; back.hidden=false;
    pop.scrollTop=0;
  }

  /* 目前畫面（一張或左右兩頁）上的單位範圍與出現的詞 */
  function visibleInfo(){
    var per=(st.layout&&st.layout.per)||1, p0=st.cur*per, units=[], terms=[], seen={};
    var leaves=[];
    var sh=st.sheets[st.cur]; if(sh) leaves=[].slice.call(sh.querySelectorAll('.leaf[data-p]'));
    for(var p=p0;p<p0+per&&st.pages&&p<st.pages.length;p++){
      var P=st.pages[p];
      (P.cols||[]).forEach(function(cl){ (cl.ui||[]).forEach(function(u){ if(u!=null&&u!=='') units.push(+u); }); });
    }
    leaves.forEach(function(lf){ var cs=lf.querySelectorAll('.c.nt'); for(var i=0;i<cs.length;i++){ var o=N.occ[+cs[i].getAttribute('data-nt')]; if(o&&!seen[o.term]){ seen[o.term]=1; terms.push({term:o.term,pos:o.start}); } } });
    terms.sort(function(a,b){ return a.pos-b.pos; });
    units.sort(function(a,b){ return a-b; });
    return {units:units,terms:terms,p0:p0,per:per};
  }
  function sectionOf(u){ var S=N.data.sections||[]; for(var i=0;i<S.length;i++) if(u>=S[i].uStart&&u<=S[i].uEnd) return i; return u<S[0].uStart?0:S.length-1; }
  function currentSection(){
    var v=visibleInfo();
    if(v.units.length) return sectionOf(v.units[0]);   // 畫面（單頁或左右兩頁）最前面一個字所在的小段
    // 只有經名的頁：往後找第一個有字的頁
    for(var p=v.p0+v.per;st.pages&&p<st.pages.length;p++){ var P=st.pages[p], f=null; (P.cols||[]).forEach(function(cl){ (cl.ui||[]).forEach(function(u){ if(f==null&&u!=null) f=+u; }); }); if(f!=null) return sectionOf(f); }
    return (N.data.sections||[]).length-1;
  }
  function updateToggle(){ var t=ins&&ins.querySelector('.nt-toggle'); if(!t) return; t.setAttribute('aria-checked',N.on?'true':'false'); t.querySelector('.nt-sw').textContent=N.on?'開':'關'; t.classList.toggle('off',!N.on); }
  /* 詳細解釋（River 2026-12-24）：小段若有 explain（字串或字串陣列，陣列每個元素是一段），顯示在大意與重點之下、本頁詞彙之前。沒有 explain 的經完全不變。 */
  function explainHTML(s){
    var ex=s&&s.explain, ps=[];
    if(typeof ex==='string') ps=[ex]; else if(ex&&typeof ex.length==='number'){ for(var k=0;k<ex.length;k++) if(typeof ex[k]==='string') ps.push(ex[k]); }
    ps=ps.filter(function(p){ return p.trim()!==''; });
    if(!ps.length) return '';
    return '<div class="nt-explain"><div class="nt-lbl">詳細解釋</div>'+ps.map(function(p){ return '<p>'+esc(p)+'</p>'; }).join('')+'</div>';
  }

  /* 註釋插頁中的佛菩薩圖像：每尊最多五張，可切換 */
  var figBox=null, figIdx={}, figCur=null;
  function figList(s){
    var F=(N.data&&N.data.figures)||[];
    return F.filter(function(f){ return f.sections.indexOf(s.id)>=0; }).sort(function(a,b){ return (a.order[s.id]||0)-(b.order[s.id]||0); });
  }
  function figGet(key){ return ((N.data&&N.data.figures)||[]).filter(function(x){ return x.key===key; })[0]; }
  function figImgs(f){ return (f.images&&f.images.length)?f.images:[f]; }
  function figAt(f){ var n=figImgs(f).length, i=figIdx[N.bookId+':'+f.key]||0; return i<n?i:0; }
  function figSrc(im){ return 'images/'+esc(N.bookId)+'/'+esc(im.file); }
  function figCredit(im){
    if(im.schematic) return '示意圖：'+esc(im.schematicNote||'依經文描述繪製的示意圖，並非現存的藝術作品。');
    var lic=im.licenseUrl?'<a href="'+esc(im.licenseUrl)+'" target="_blank" rel="noopener">'+esc(im.license)+'</a>':esc(im.license);
    return esc(im.title)+'・'+esc(im.by)+'・'+lic+'・<a href="'+esc(im.source)+'" target="_blank" rel="noopener">來源</a>';
  }
  function figTag(im){ return '<i class="nt-figtag"'+(im.schematic?'':' hidden')+'>示意</i>'; }
  function figNav(f,cls){
    var n=figImgs(f).length; if(n<2) return '';
    return '<div class="'+cls+'" data-fig="'+esc(f.key)+'"><button type="button" class="nt-figsw" data-fig="'+esc(f.key)+'" data-d="-1" aria-label="上一張圖像">‹</button>'+
      '<span class="nt-fign" aria-live="polite">'+(figAt(f)+1)+'/'+n+'</span>'+
      '<button type="button" class="nt-figsw" data-fig="'+esc(f.key)+'" data-d="1" aria-label="下一張圖像">›</button></div>';
  }
  function figHTML(s){
    var L=figList(s); if(!L.length) return '';
    return '<div class="nt-figs"><div class="nt-lbl">佛菩薩圖像</div><div class="nt-figgrid">'+L.map(function(f){
      var nm=f.labels[s.id]||f.figure, im=figImgs(f)[figAt(f)];
      return '<div class="nt-figcell" data-fig="'+esc(f.key)+'"><button type="button" class="nt-fig" data-fig="'+esc(f.key)+'" data-sec="'+s.id+'"><img loading="lazy" decoding="async" src="'+figSrc(im)+'" alt="'+esc(nm)+'">'+figTag(im)+'<span>'+esc(nm)+'</span></button>'+figNav(f,'nt-fignav')+'</div>';
    }).join('')+'</div><details class="nt-figcred"><summary>圖像來源與授權</summary><ul>'+L.map(function(f){
      var nm=esc(f.labels[s.id]||f.figure), I=figImgs(f);
      if(I.length<2) return '<li>'+nm+'：'+figCredit(I[0])+'</li>';
      return '<li>'+nm+'<ol>'+I.map(function(im){ return '<li>'+figCredit(im)+'</li>'; }).join('')+'</ol></li>';
    }).join('')+'</ul></details></div>';
  }
  function figSwitch(key,d){
    var f=figGet(key); if(!f) return;
    var I=figImgs(f), n=I.length; if(n<2) return;
    var i=(figAt(f)+d+n)%n; figIdx[N.bookId+':'+key]=i;
    var cells=D.querySelectorAll('.nt-figcell');
    for(var k=0;k<cells.length;k++){ if(cells[k].getAttribute('data-fig')!==key) continue;
      cells[k].querySelector('img').src='images/'+N.bookId+'/'+I[i].file;
      var tg=cells[k].querySelector('.nt-figtag'); if(tg) tg.hidden=!I[i].schematic;
      var c=cells[k].querySelector('.nt-fign'); if(c) c.textContent=(i+1)+'/'+n; }
    if(figBox&&!figBox.hidden&&figCur&&figCur.key===key) figFill();
  }
  function figFill(){
    var f=figGet(figCur.key), I=figImgs(f), i=figAt(f), im=I[i], nm=f.labels[figCur.sec]||f.figure;
    var img=figBox.querySelector('img'); img.src='images/'+N.bookId+'/'+im.file; img.alt=nm;
    var c=figBox.querySelector('.nt-fign'); if(c) c.textContent=(i+1)+'/'+I.length;
    figBox.querySelector('.nt-figtag').hidden=!im.schematic;
    var note=im.note!==undefined?im.note:f.note;
    figBox.querySelector('figcaption').innerHTML='<b>'+esc(nm)+'</b>'+(note?'<p>'+esc(note)+'</p>':'')+'<small>'+figCredit(im)+'</small>';
  }
  function closeFig(){ if(!figBox||figBox.hidden) return; figBox.hidden=true;
    var cells=D.querySelectorAll('.nt-fig');
    for(var k=0;k<cells.length;k++) if(figCur&&cells[k].getAttribute('data-fig')===figCur.key){ cells[k].focus({preventScroll:true}); break; } }
  function openFig(key,sec){
    var f=figGet(key); if(!f) return;
    if(!figBox){ figBox=D.createElement('div'); figBox.id='ntfig'; figBox.setAttribute('role','dialog'); figBox.setAttribute('aria-modal','true'); D.body.appendChild(figBox);
      figBox.addEventListener('click',function(e){ e.stopPropagation();
        var b=e.target.closest&&e.target.closest('.nt-figsw');
        if(b){ figSwitch(b.getAttribute('data-fig'),+b.getAttribute('data-d')); return; }
        if(e.target===figBox||e.target.closest('.ntfig-x')) closeFig(); });
      ['wheel','touchstart','touchmove','touchend','pointerdown','pointerup'].forEach(function(t){ figBox.addEventListener(t,function(e){ e.stopPropagation(); }); }); }
    var nm=f.labels[sec]||f.figure;
    figCur={key:key,sec:sec};
    figBox.setAttribute('aria-label',nm);
    figBox.innerHTML='<figure><button type="button" class="ntfig-x" aria-label="關閉">✕</button><div class="ntfig-pic"><img alt="'+esc(nm)+'"><i class="nt-figtag" hidden>示意</i></div>'+figNav(f,'ntfig-nav')+'<figcaption></figcaption></figure>';
    figFill();
    figBox.hidden=false; figBox.querySelector('.ntfig-x').focus({preventScroll:true});
  }
  /* 切換圖像時不讓閱讀頁翻頁：在 window 捕獲階段先攔下 */
  window.addEventListener('keydown',function(e){
    if(e.ctrlKey||e.metaKey||e.altKey) return;
    var k=e.key, t=e.target;
    if(figBox&&!figBox.hidden){
      e.stopPropagation();
      if(k==='Escape'||k==='Esc'){ e.preventDefault(); closeFig(); }
      else if(k==='ArrowLeft'||k==='ArrowRight'){ e.preventDefault(); if(figCur) figSwitch(figCur.key,k==='ArrowLeft'?-1:1); }
      else if(k==='ArrowUp'||k==='ArrowDown'||k==='PageUp'||k==='PageDown'||k==='Home'||k==='End'||((k===' '||k==='Spacebar')&&!(t&&t.tagName==='BUTTON'))) e.preventDefault();
      return;
    }
    var cell=t&&t.closest&&t.closest('.nt-figcell');
    if(cell&&(k==='ArrowLeft'||k==='ArrowRight')){
      var f=figGet(cell.getAttribute('data-fig'));
      if(f&&figImgs(f).length>1){ e.preventDefault(); e.stopPropagation(); figSwitch(f.key,k==='ArrowLeft'?-1:1); }
    }
  },true);

  function showSection(i){
    var S=N.data.sections||[]; i=Math.max(0,Math.min(S.length-1,i)); N.sheetSec=i; var s=S[i];
    var v=visibleInfo(), here=currentSection();
    var chips=v.terms.length?v.terms.map(function(t){ return '<button type="button" class="nt-chip" data-term="'+esc(t.term)+'">'+esc(t.term)+'</button>'; }).join(''):'<span class="nt-none">這一頁沒有標示的詞彙</span>';
    var sheet=ins.querySelector('.nt-page');
    sheet.dataset.mode='sec';
    sheet.innerHTML='<div class="nt-hd"><div class="nt-nav"><button type="button" class="nt-prev" aria-label="上一段"'+(i<=0?' disabled':'')+'>‹ 上一段</button><button type="button" class="nt-next" aria-label="下一段"'+(i>=S.length-1?' disabled':'')+'>下一段 ›</button></div>'+
      '<span class="nt-idx">第 '+(i+1)+' ／ '+S.length+' 段</span><button type="button" class="nt-x" aria-label="關閉">✕</button></div>'+
      '<div class="nt-body"><div class="nt-fen"><span class="nt-badge">'+esc(s.fen)+'</span>'+(i!==here?'<span class="nt-peek">（非本頁段落）</span>':'')+'</div>'+
      '<h2 class="nt-title">'+esc(s.title)+'</h2>'+
      '<p class="nt-sum">'+esc(s.summary)+'</p>'+
      (s.note?'<p class="nt-note"><span>重點</span>'+esc(s.note)+'</p>':'')+
      figHTML(s)+
      explainHTML(s)+
      '<div class="nt-terms"><div class="nt-lbl">本頁詞彙</div><div class="nt-chips">'+chips+'</div></div></div>'+
      '<div class="nt-ft"><button type="button" class="nt-toggle" role="switch"><span>經文詞彙標示：</span><span class="nt-sw"></span></button></div>';
    updateToggle();
    sheet.querySelector('.nt-body').scrollTop=0;
  }
  function openSection(){
    if(!N.data||!st.sheets.length) return; ensureUI(); pop.hidden=true; back.hidden=true; sheet.hidden=true;
    var k=st.cur;
    if(insertOpen()&&ins.parentNode) ins.parentNode.removeChild(ins);   /* 插頁開著但人在別屏：把插頁移到目前這一屏後面 */
    if(!placeInsert(k)) return;
    insOpen=true; insView=true;
    showSection(currentSection());
    scrollToInsert(true);
  }

  function reset(){ closeAll(); insAt=-1; N.data=null; N.bookId=null; N.occ=null; N.cells=null; R.classList.remove('notes-marks','notes-book'); if(btn) btn.hidden=true; }
  function load(b){
    if(!b||b.hasNotes!==true){ reset(); return; }
    var bid=b.id;
    if(N.data&&N.bookId===bid){
      closeAll();
      buildIndex(b, curUnitStart());
      applyMarks();
      return;
    }
    reset();
    fetch('books/'+bid+'.notes.json',{cache:'no-cache'}).then(function(r){ if(!r.ok) throw new Error('notes '+r.status); return r.json(); }).then(function(d){
      if(!st.book||st.book.id!==bid) return;
      N.data=d; N.bookId=bid; buildIndex(st.book, curUnitStart()); ensureUI(); btn.hidden=false; R.classList.add('notes-book');
      applyMarks();
    }).catch(function(e){ console.warn('註釋載入失敗',e&&e.message); });
  }
  (window.__readerHooks=window.__readerHooks||[]).push(function(n){
    if(n==='book'){ load(st.book); return; }
    if(n==='layout'&&insOpen&&N.data&&st.sheets.length){
      /* 重新分頁（轉向、改字級）會清空閱讀區，插頁要重新放回目前這一屏後面 */
      var k=Math.max(0,Math.min(st.sheets.length-1,insAt));
      insOpen=false;
      if(placeInsert(k)){ insOpen=true; showSection(N.sheetSec); if(insView) setTimeout(function(){ scrollToInsert(false); },0); }
    }
    if(N.data) applyMarks();
  });
  /* 在插頁上按「上一頁」或往前的方向鍵：先回到插頁前面那一屏經文，而不是跳過它回到更前面一屏 */
  function onInsertScreen(){ return insertOpen() && Math.abs(ins.getBoundingClientRect().top-sc.getBoundingClientRect().top) < sc.clientHeight*0.5; }   /* 注意：offsetTop 不是相對閱讀區，要用畫面座標 */
  function backToAnchor(e){ if(!onInsertScreen()||!st.sheets[insAt]) return; e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    sc.scrollTo({top:st.sheets[insAt].offsetTop,behavior:'smooth'}); }
  $('pv').addEventListener('click',backToAnchor,true);
  D.addEventListener('keydown',function(e){ if(e.ctrlKey||e.metaKey||e.altKey) return; var tn=(e.target&&e.target.tagName)||''; if(tn==='INPUT'||tn==='SELECT'||tn==='TEXTAREA') return;
    var k=e.key; if(k==='ArrowUp'||k==='ArrowRight'||k==='PageUp'||((k===' '||k==='Spacebar')&&e.shiftKey&&tn!=='BUTTON')) backToAnchor(e); },true);
  /* 記錄使用者目前看的是插頁還是經文屏（只影響關閉詞彙彈窗後回到哪裡） */
  sc.addEventListener('scroll',function(){
    if(!insertOpen()) return;
    var top=sc.scrollTop, h=sc.clientHeight;
    insView=Math.abs(ins.getBoundingClientRect().top-sc.getBoundingClientRect().top)<h*0.5;
    if(btn) btn.setAttribute('aria-pressed',insView?'true':'false');
  },{passive:true});
  if(window.MutationObserver) new MutationObserver(function(){ if(N.data&&N.on) markDOM(); }).observe(sc,{childList:true,subtree:true});
  window.__readerNotes=N;
})();
})();
