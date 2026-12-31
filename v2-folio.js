/* Sample posters and editor swatches use the same compositor as the final film.
   The sample is a separate in-memory project, never a photo-library entry. */
import { ProjectRenderer, totalDuration, idsOf, THEMES } from './v2-renderer.js';

const el = id => document.getElementById(id);
const styles = ['journal','film','editorial'];
const desc = {
  journal:'纸页与胶带，收好每一个日常。',
  film:'暖色胶片，缓缓横移的旧时光。',
  editorial:'大幅照片与留白，像翻开一本杂志。',
};
const examples = [1, 9, 3];
const stills = new Map();
let revision=0, demo=null, sampleToken=0, reelKey='';
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function swipe(element, move) {
  let touch=null, blockTap=false;
  element.addEventListener('pointerdown', e=>{
    if (!e.isPrimary) { touch=null; return; }
    blockTap=false;
    touch=[e.clientX,e.clientY];
  });
  element.addEventListener('pointercancel', ()=>{touch=null;});
  element.addEventListener('pointerup', e=>{
    if (!touch) return;
    const x=e.clientX-touch[0], y=e.clientY-touch[1];
    touch=null;
    if (Math.abs(x)>36 && Math.abs(x)>Math.abs(y)*1.25) {
      blockTap=true;
      move(x<0 ? 1 : -1);
    }
  });
  element.addEventListener('click', e=>{
    if(blockTap && e.detail){e.stopImmediatePropagation();e.preventDefault();blockTap=false;}
  },true);
}

function stopSample() {
  ++sampleToken;
  if (demo) {cancelAnimationFrame(demo.frame);demo.renderer.close();}
  demo=null;
}

function runSample() {
  const d=demo;
  if (!d || d.running) return;
  if (d.t>=d.total) d.t=0;
  d.running=true;
  d.base=performance.now()-1000*d.t;
  el('playAgain').textContent='暂停';
  const tick=async()=>{
    if (d!==demo || !d.running) return;
    d.t=Math.min(d.total,(performance.now()-d.base)/1000);
    await d.renderer.drawAtTime(d.ctx,d.t,960);
    if (d!==demo || !d.running) return;
    if(d.snap && performance.now()-d.last>100){
      el('demoSnapshot').src=el('demoScreen').toDataURL('image/jpeg',.88);d.last=performance.now();
    }
    el('demoTime').value=d.t/d.total;
    if (d.t>=d.total) {
      d.running=false;
      el('playAgain').textContent='重播';
    } else d.frame=requestAnimationFrame(()=>tick().catch(d.error));
  };
  tick().catch(d.error);
}

async function playSample(theme,snap,error){
  stopSample();
  const token=sampleToken, dialog=el('demoPlayer');
  el('demoTitle').textContent=THEMES[theme]+' · 样片';
  el('demoTime').value=0;
  el('playAgain').disabled=true;
  el('playAgain').textContent='准备中';
  const canvas=el('demoScreen');
  canvas.hidden=snap;
  canvas.width=960;
  el('demoSnapshot').hidden=!snap;
  el('demoSnapshot').removeAttribute('src');
  dialog.showModal();
  const i=styles.indexOf(theme);
  const shots=[[1,2,4,5,7],[9,7,6,8,1],[3,4,2,6,1]][i];
  const photos=new Map();
  await Promise.all(shots.map(async (id,index)=>{
    const r=await fetch('v2-demo-'+id+'.jpg');
    if(!r.ok) throw new Error('样片资源未加载完成，请稍后重试');
    photos.set(id,{id,blob:await r.blob(),date:'2026-08-'+(10+index),dateKnown:true});
  }));
  if(token!==sampleToken || !dialog.open) return;
  const project={
    settings:{theme,showCover:true,coverSeconds:1.9,transition:.48,showDates:false,coverId:shots[0],showEnd:false},
    shots:shots.slice(1).map(n=>({t:'s',n,d:2.2,c:''})),
  };
  const renderer=new ProjectRenderer(project,photos);
  demo={renderer,ctx:canvas.getContext('2d'),total:totalDuration(project),running:false,t:0,last:0,snap,error};
  el('playAgain').disabled=false;
  runSample();
}

export function setupFolio({state,choose,pick,openLibrary,focus,mode,music,report,snap}){
  const fail=err=>{el('demoPlayer').close();report(err);};
  function step(delta){
    const i=styles.indexOf(state.project.settings.theme);
    choose(styles[(i+delta+styles.length)%styles.length]).catch(report);
  }
  el('folioTabs').innerHTML=styles.map((t,i)=>`<button type="button" data-style-id="${t}" aria-label="${THEMES[t]}"><img alt="" draggable="false" src="v2-demo-${examples[i]}.jpg"><span>${THEMES[t]}</span></button>`).join('');
  el('themeSeg').innerHTML=styles.map(t=>`<button type="button" data-theme="${t}"><span class="live-frame"><img id="swatch-${t}" alt="" draggable="false"><i>✓</i></span><b>${THEMES[t]}</b></button>`).join('');
  el('folioTabs').onclick=e=>{
    const item=e.target.closest('[data-style-id]');
    if(item) choose(item.dataset.styleId).catch(report);
  };
  el('prevStyle').onclick=()=>step(-1);
  el('nextStyle').onclick=()=>step(1);
  swipe(el('folio'),step);
  swipe(el('themeSeg'),step);
  el('demoPlay').onclick=()=>playSample(state.project.settings.theme,snap,fail).catch(fail);
  el('demoPlayer').addEventListener('close',stopSample);
  el('playAgain').onclick=()=>{
    if (!demo) return;
    if(demo.running){
      demo.running=false;cancelAnimationFrame(demo.frame);
      el('playAgain').textContent='继续';
    }else runSample();
  };
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden && demo?.running) el('playAgain').click();
  });
  el('demoChoose').onclick=()=>{el('demoPlayer').close();pick();};
  el('chooseFirst').onclick=()=>pick();
  el('takeFirst').onclick=()=>pick('camera');
  for (const key of ['recoverLibrary','addPhotos','addMore']) el(key).onclick=()=>openLibrary('add');
  el('toGrid').onclick=()=>mode('grid');
  el('reel').onclick=e=>{
    const btn=e.target.closest('[data-jump]');
    if(btn) focus(+btn.dataset.jump).catch(report);
  };
  el('soundBtn').onclick=el('filmMeta').onclick=music;
  return step;
}

export function showStyle(theme) {
  const i=Math.max(0,styles.indexOf(theme));
  el('folioNo').textContent='0'+(i+1);
  el('folioName').textContent=THEMES[theme];
  el('folioCopy').textContent=desc[theme];
  for(const p of document.querySelectorAll('[data-art]')) p.hidden=p.dataset.art!==theme;
  for(const b of el('folioTabs').children) b.setAttribute('aria-pressed',String(b.dataset.styleId===theme));
}

export function updateReel(state) {
  const key=state.project.id+':'+state.project.shots.map(s=>s.id+idsOf(s).join('/')).join(',');
  if (key===reelKey) return;
  reelKey=key;
  const reel=el('reel');
  delete reel.dataset.page;
  reel.replaceChildren(...state.project.shots.map((shot,i)=>{
    const b=document.createElement('button');
    b.type='button';b.dataset.jump=i+1;b.setAttribute('aria-label','查看第 '+(i+1)+' 页');
    const img=new Image();img.loading='lazy';img.alt='';img.src=state.thumbs.get(idsOf(shot)[0])||'';
    const label=document.createElement('span');label.textContent=String(i+1).padStart(2,'0');
    b.append(img,label);
    return b;
  }));
}

export function refreshSwatches(state) {
  const id=++revision, p=state.project;
  if (!p?.shots.length || state.mode!=='theme') return;
  const index=p.settings.showCover?0:1;
  const first=p.shots[0], cover=p.settings.coverId;
  const photos=new Map();
  for(const pid of new Set([...idsOf(first),cover])){
    const ph=state.photos.get(pid);
    if(ph) photos.set(pid,{...ph,blob:ph.thumbBlob||ph.blob});
  }
  const key=JSON.stringify([p.id,first,{...p.settings,theme:null}]);
  if(stills.get('key')===key) return;
  (async()=>{
    for (const theme of styles) {
      const renderer=new ProjectRenderer({...p,settings:{...p.settings,theme}},photos);
      try{
        const frame=await renderer.getStill(index,320);
        if (id!==revision || !frame) return;
        el('swatch-'+theme).src=frame.toDataURL('image/jpeg',.9);
      } finally {renderer.close();}
    }
    stills.set('key',key);
  })().catch(e=>console.warn('模板预览生成失败',e));
}

export function flagPage(i){
  const reel=el('reel');
  if (reel.dataset.page===String(i)) return;
  reel.dataset.page=i;
  const current=reel.querySelector('[aria-current]');
  current?.removeAttribute('aria-current');
  const btn=reel.children[i-1];
  if(btn){
    btn.setAttribute('aria-current','true');
    const r=btn.getBoundingClientRect(),host=reel.getBoundingClientRect();
    if(r.left<host.left||r.right>host.right)reel.scrollBy({left:r.left-host.left-host.width/2+r.width/2,behavior:reduce()?'instant':'smooth'});
  }
}

