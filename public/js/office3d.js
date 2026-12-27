// Real 3D view of the virtual office. Falls back to the 2D canvas if WebGL is unavailable.
import * as THREE from '/vendor/three/three.module.min.js';
import {RoundedBoxGeometry} from '/vendor/three/RoundedBoxGeometry.js';
import {RoomEnvironment} from '/vendor/three/RoomEnvironment.js';

const host=document.getElementById('office-viewport');
const bridge=window.officeBridge;
if(host&&bridge) try{ start(); }catch(err){ console.warn('3D office unavailable:',err); window.office3dActive=false; }

function start(){
const V=THREE.Vector3;
const small=matchMedia('(max-width: 700px)').matches;
const R=new THREE.WebGLRenderer({antialias:true,powerPreference:'high-performance'});
R.setPixelRatio(Math.min(devicePixelRatio,small?1.5:2));
R.shadowMap.enabled=true;R.shadowMap.type=THREE.PCFSoftShadowMap;R.toneMapping=THREE.ACESFilmicToneMapping;R.toneMappingExposure=1.05;
const layer=document.createElement('div');layer.className='office3d';
const tagBox=document.createElement('div');tagBox.className='office3d-tags';
const status=document.createElement('div');status.className='office3d-status';
layer.append(R.domElement,tagBox,status);host.prepend(layer);
const toggle=document.createElement('button');toggle.type='button';toggle.className='office3d-toggle';host.append(toggle);
const S=new THREE.Scene();S.background=new THREE.Color('#151a26');
S.environment=new THREE.PMREMGenerator(R).fromScene(new RoomEnvironment(),.04).texture;S.environmentIntensity=.45;
const cam=new THREE.PerspectiveCamera(36,1,.1,200);
const M=(c,o={})=>new THREE.MeshStandardMaterial({color:c,roughness:.7,...o});
function mesh(g,m,x=0,y=0,z=0,p=S,cast=true){const o=new THREE.Mesh(g,m);o.position.set(x,y,z);o.castShadow=cast;o.receiveShadow=true;p.add(o);return o}
const rbox=(w,h,d,r=.04)=>new RoundedBoxGeometry(w,h,d,3,Math.min(r,w/2.1,h/2.1,d/2.1));
const box=(w,h,d,m,x,y,z,p,r)=>mesh(rbox(w,h,d,r),m,x,y,z,p);
function ctex(w,h,draw){const c=document.createElement('canvas');c.width=w;c.height=h;draw(c.getContext('2d'));const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;t.anisotropy=8;return t}
let seed=7;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647;
// floor: wooden planks
const wood=ctex(1024,1024,g=>{for(let i=0;i<16;i++){let y=-rnd()*300;while(y<1024){const h=200+rnd()*260;g.fillStyle=`hsl(${28+rnd()*6},${38+rnd()*10}%,${40+rnd()*12}%)`;g.fillRect(i*64,y,63,h-2);g.strokeStyle='#3b21101f';for(let k=0;k<14;k++){g.beginPath();const x=i*64+rnd()*62;g.moveTo(x,y);g.bezierCurveTo(x+6,y+h*.3,x-6,y+h*.6,x+2,y+h);g.stroke()}y+=h}}});
mesh(new THREE.BoxGeometry(16,.3,12),M('#fff',{map:wood,roughness:.42}),0,-.15,0,S,false);
// rug
const rug=(x,z,w,d,c)=>mesh(rbox(w,.02,d,.01),M(c,{roughness:1}),x,.012,z,S,false);
rug(-3.6,.6,6,6.6,'#46536b');rug(4.6,2.4,4.6,4,'#8a5a44');
// walls and city windows
const wall=M('#d9d3c8',{roughness:.95});
const city=ctex(1024,512,g=>{const s=g.createLinearGradient(0,0,0,512);s.addColorStop(0,'#3b4d7a');s.addColorStop(.65,'#e58f6b');s.addColorStop(1,'#f7c58a');g.fillStyle=s;g.fillRect(0,0,1024,512);for(let L=0;L<2;L++){let x=0;while(x<1024){const w=34+rnd()*60,h=90+rnd()*(230-L*60);g.fillStyle=L?'#1b2138':'#3a3f61';g.fillRect(x,512-h,w,h);g.fillStyle='#ffd98a';for(let yy=512-h+10;yy<500;yy+=17)for(let xx=x+6;xx<x+w-8;xx+=13)if(rnd()<.3)g.fillRect(xx,yy,5,8);x+=w+4+rnd()*14}}});
box(16,.9,.25,wall,0,.45,-6);box(16,.45,.25,wall,0,3.95,-6);
mesh(new THREE.PlaneGeometry(16,2.9),new THREE.MeshBasicMaterial({map:city}),0,2.3,-6.1,S,false);
const frame=M('#22262f',{metalness:.6,roughness:.35});
for(let x=-8;x<=8;x+=2.29)box(.09,2.85,.2,frame,x,2.3,-5.98);
box(16,.08,.2,frame,0,.93,-5.98);
box(.25,4.2,12,wall,-8,2.1,0);
// wall art + whiteboard
const board=ctex(1024,640,g=>{g.fillStyle='#fbfbf8';g.fillRect(0,0,1024,640);g.fillStyle='#1f2937';g.font='bold 54px sans-serif';g.fillText('SPRINT 04 · ROADMAP',50,90);const b=(x,y,t,c)=>{g.strokeStyle=c;g.lineWidth=7;g.strokeRect(x,y,230,110);g.fillStyle=c;g.font='bold 40px sans-serif';g.fillText(t,x+30,y+70)};b(60,180,'Plan','#2563eb');b(390,180,'Design','#db2777');b(720,180,'Build','#059669');b(390,420,'Test','#d97706');b(720,420,'Deploy','#7c3aed');g.strokeStyle='#374151';g.lineWidth=6;[[290,235,390,235],[620,235,720,235],[835,290,835,420],[720,475,620,475]].forEach(a=>{g.beginPath();g.moveTo(a[0],a[1]);g.lineTo(a[2],a[3]);g.stroke()})});
box(.08,1.95,3.1,frame,-7.84,2.15,2.2);
mesh(new THREE.PlaneGeometry(2.95,1.8),M('#fff',{map:board,roughness:.3}),-7.79,2.15,2.2,S,false).rotation.y=Math.PI/2;

const screens=[];
function screenTex(){const c=document.createElement('canvas');c.width=320;c.height=200;const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;const lines=[...Array(24)].map(()=>({in:Math.floor(rnd()*4)*18,w:[...Array(1+Math.floor(rnd()*4))].map(()=>[20+rnd()*60,['#7dd3fc','#f9a8d4','#86efac','#fde68a','#cbd5e1'][Math.floor(rnd()*5)]])}));screens.push({g:c.getContext('2d'),t,lines,sp:2+rnd()*2,on:false,drawn:null});return t}
function drawScreens(time){for(const s of screens){if(!s.on&&s.drawn===false)continue;const g=s.g;g.fillStyle='#0b1220';g.fillRect(0,0,320,200);g.fillStyle='#1e293b';g.fillRect(0,0,320,18);const off=s.on?time*s.sp*9:0;g.globalAlpha=s.on?1:.22;for(let i=0;i<12;i++){const n=i+Math.floor(off/17),L=s.lines[n%24];let x=14+L.in;const y=28+i*17-(off%17);for(const [w,c] of L.w){g.fillStyle=c;g.fillRect(x,y,w,7);x+=w+8}}g.globalAlpha=1;s.drawn=s.on;s.t.needsUpdate=true}}
function desk(x,z,ry){const d=new THREE.Group();d.position.set(x,0,z);d.rotation.y=ry;S.add(d);
 box(1.8,.07,.9,M('#e8ddcb',{roughness:.35}),0,.76,0,d);
 for(const sx of[-.82,.82])for(const sz of[-.36,.36])box(.06,.73,.06,frame,sx,.37,sz,d,.02);
 box(.82,.5,.04,frame,0,1.2,-.24,d);box(.06,.18,.05,frame,0,.89,-.27,d);box(.3,.02,.2,frame,0,.8,-.24,d);
 const tex=screenTex();d.userData.screen=screens[screens.length-1];mesh(new THREE.PlaneGeometry(.77,.45),new THREE.MeshBasicMaterial({map:tex,toneMapped:false}),0,1.2,-.217,d,false);
 box(.52,.025,.18,M('#d5d9e0'),0,.81,.14,d,.01);box(.09,.03,.13,M('#d5d9e0'),.4,.812,.15,d,.02);
 const mug=['#ef4444','#3b82f6','#f59e0b','#fff'][Math.floor(rnd()*4)];mesh(new THREE.CylinderGeometry(.055,.05,.12,20),M(mug,{roughness:.25}),-.65,.855,.05,d);
 // chair
 const ch=M('#2b313d',{roughness:.6});box(.56,.09,.54,ch,0,.5,.66,d);box(.52,.66,.08,ch,0,.93,.95,d);
 mesh(new THREE.CylinderGeometry(.035,.035,.38,12),frame,0,.27,.66,d);for(let i=0;i<5;i++){const a=i*1.257,leg=box(.34,.04,.05,frame,Math.cos(a)*.16,.08,.66+Math.sin(a)*.16,d,.015);leg.rotation.y=-a}
 return d}

const cap=(r,l,m,p,y)=>mesh(new THREE.CapsuleGeometry(r,l,6,16),m,0,y,0,p);
const piv=(p,x,y,z)=>{const g=new THREE.Group();g.position.set(x,y,z);p.add(g);return g};
function human(shirt,pants,hair,skin,long){const root=new THREE.Group();S.add(root);
 const sk=M(skin,{roughness:.55}),sh=M(shirt,{roughness:.85}),pa=M(pants,{roughness:.9}),ha=M(hair,{roughness:.6}),shoe=M('#1f2430',{roughness:.4}),eye=M('#1b1b22');
 const hips=piv(root,0,.92,0);mesh(rbox(.3,.17,.2,.07),pa,0,0,0,hips);
 const chest=piv(hips,0,.06,0);const torso=cap(.17,.3,sh,chest,.25);torso.scale.set(1.08,1,.72);
 cap(.05,.06,sk,chest,.55);const head=piv(chest,0,.73,0);
 mesh(new THREE.SphereGeometry(.14,32,24),sk,0,0,0,head).scale.set(.95,1.08,.98);
 mesh(new THREE.SphereGeometry(.15,32,24,0,Math.PI*2,0,Math.PI*.52),ha,0,.015,-.008,head).rotation.x=-.28;
 mesh(new THREE.SphereGeometry(.142,24,16,Math.PI,Math.PI,0,Math.PI*.75),ha,0,0,-.012,head);
 if(long)mesh(rbox(.25,.3,.1,.05),ha,0,-.11,-.1,head);
 for(const s of[-1,1]){mesh(new THREE.SphereGeometry(.015,10,8),eye,s*.048,.008,.13,head);box(.05,.011,.012,ha,s*.048,.042,.132,head,.004);mesh(new THREE.SphereGeometry(.028,12,10),sk,s*.135,-.005,0,head)}
 cap(.014,.022,sk,head,-.03).position.z=.14;box(.055,.011,.01,M('#9b4a45'),0,-.072,.125,head,.004);
 const arm=s=>{const a=piv(chest,s*.235,.42,0);cap(.058,.18,sh,a,-.13);const f=piv(a,0,-.29,0);cap(.044,.18,sk,f,-.12);mesh(new THREE.SphereGeometry(.052,14,12),sk,0,-.27,0,f).scale.set(.85,1.15,.6);return[a,f]};
 const leg=s=>{const t=piv(hips,s*.09,-.04,0);cap(.078,.3,pa,t,-.21);const k=piv(t,0,-.43,0);cap(.062,.29,pa,k,-.19);box(.12,.08,.24,shoe,0,-.42,.05,k,.035);return[t,k]};
 return{root,hips,chest,head,L:arm(-1),R:arm(1),l:leg(-1),r:leg(1)}}

function sit(h,t,ph,typing=1){h.hips.position.y=.63;
 for(const[th,kn]of[h.l,h.r]){th.rotation.x=-1.5;kn.rotation.x=1.45}
 h.chest.rotation.x=.08+Math.sin(t*1.6+ph)*.012;
 [h.L,h.R].forEach(([a,f],i)=>{a.rotation.set(-.42,0,i?-.08:.08);f.rotation.x=-1.05+typing*Math.sin(t*13+ph+i*2.3)*.07;f.rotation.z=(i?-.15:.15)});
 h.head.rotation.set(.06+Math.sin(t*.9+ph)*.04,Math.sin(t*.55+ph*3)*.22,0)}
function walk(h,t){const p=t*6.2;h.hips.position.y=.93+Math.abs(Math.cos(p))*.035;h.chest.rotation.set(.05,Math.sin(p)*.07,0);
 [[h.l,0],[h.r,Math.PI]].forEach(([[th,kn],o])=>{th.rotation.x=Math.sin(p+o)*.55;kn.rotation.x=Math.max(0,-Math.cos(p+o))*.9});
 [[h.L,Math.PI,.09],[h.R,0,-.09]].forEach(([[a,f],o,z])=>{a.rotation.set(Math.sin(p+o)*.45,0,-z);f.rotation.set(-.3,0,0)});h.head.rotation.set(0,0,0)}

// plants, sofa, shelf, lamps
function plant(x,z,s=1){mesh(new THREE.CylinderGeometry(.24*s,.17*s,.45*s,24),M('#c8643c',{roughness:.8}),x,.22*s,z);const leaf=[M('#2f7d46'),M('#3f9656'),M('#52a862')];for(let i=0;i<42;i++){const l=mesh(new THREE.SphereGeometry(.14*s,10,8),leaf[i%3],x+(rnd()-.5)*.55*s,(.6+rnd()*.85)*s,z+(rnd()-.5)*.55*s);l.scale.set(.55,1.25,.22);l.rotation.set((rnd()-.5)*1.6,rnd()*3,(rnd()-.5)*1.6)}}
plant(-7.2,-5,1.4);plant(7.2,-5,1.5);plant(-7.2,5,1.1);plant(1.2,-5.2,1);plant(7.3,.2,1.2);
const sofa=M('#c2703d',{roughness:.95});box(2.8,.34,.95,sofa,5,.3,-4.6,S,.12);box(2.8,.62,.25,sofa,5,.72,-5.02,S,.12);for(const s of[-1,1])box(.25,.55,.95,sofa,5+s*1.5,.46,-4.6,S,.11);for(const s of[-.65,.65])box(1.2,.16,.7,M('#d98552',{roughness:1}),5+s,.53,-4.5,S,.07);
for(const[x,z]of[[-3.7,0],[4.6,2.4]]){mesh(new THREE.CylinderGeometry(.008,.008,1.6,6),frame,x,3.6,z,S,false);mesh(new THREE.ConeGeometry(.42,.32,32,1,true),M('#111827',{side:THREE.DoubleSide,metalness:.5,roughness:.3}),x,2.72,z,S,false);mesh(new THREE.SphereGeometry(.11,16,12),new THREE.MeshBasicMaterial({color:'#fff1cf'}),x,2.66,z,S,false);const p=new THREE.PointLight('#ffc98a',9,7,2);p.position.set(x,2.5,z);S.add(p)}
S.add(new THREE.HemisphereLight('#cfe0ff','#6b5040',.55));
const sun=new THREE.DirectionalLight('#ffd9ae',2.3);sun.position.set(6,9,4);sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);Object.assign(sun.shadow.camera,{left:-11,right:11,top:11,bottom:-11,near:1,far:30});sun.shadow.bias=-.0003;sun.shadow.radius=4;S.add(sun);


const SKIN=['#f0c19b','#c98d65','#a86f4c','#e0a87e'];
const LONG=['PM','BA','DESIGNER','SECURITY'];
// Where each role sits: nine desks in three rows, PM and BA at the meeting table.
const DESKS={DESIGNER:[-5.6,-2.6],FRONTEND:[-3.2,-2.6],BACKEND:[-.8,-2.6],DATABASE:[-5.6,.4],AI_ENGINEER:[-3.2,.4],CODE_REVIEWER:[-.8,.4],SECURITY:[-5.6,3.4],QA:[-3.2,3.4],DEVOPS:[-.8,3.4]};
const TABLE=[4.6,2.4],SEATS={PM:0,BA:2.1};
mesh(new THREE.CylinderGeometry(1.15,1.15,.07,48),M('#3a2a20',{roughness:.3}),TABLE[0],.76,TABLE[1]);mesh(new THREE.CylinderGeometry(.09,.35,.74,20),frame,TABLE[0],.37,TABLE[1]);
box(.5,.02,.34,M('#cbd5e1',{metalness:.7,roughness:.3}),4.5,.81,2.9,S,.008);
// CEO cabin with glass partitions
rug(4.9,-2.1,3.6,2.6,'#3f4a3c');desk(4.9,-2.5,0);
const glass=new THREE.MeshStandardMaterial({color:'#bfe3ff',transparent:true,opacity:.18,roughness:.05,metalness:.3});
mesh(new THREE.BoxGeometry(.05,1.7,2.8),glass,3,.85,-2.1,S,false);box(.08,.06,2.85,frame,3,1.72,-2.1);

const people=bridge.agents().map((a,i)=>{
  const h=human(a.shirt,['#1f2937','#334155','#111827','#232a38'][i%4],a.hair,SKIN[i%4],LONG.includes(a.role));
  const p={id:a.id,h,ph:rnd()*6,screen:null,trip:null};
  if(a.role in SEATS){const n=SEATS[a.role],x=TABLE[0]+Math.sin(n)*1.55,z=TABLE[1]+Math.cos(n)*1.55;
    box(.56,.09,.54,M('#2b313d'),x,.5,z).rotation.y=n;box(.52,.6,.08,M('#2b313d'),x+Math.sin(n)*.3,.9,z+Math.cos(n)*.3).rotation.y=n;mesh(new THREE.CylinderGeometry(.04,.3,.45,12),frame,x,.23,z);
    p.seat=new V(x,0,z);p.ry=n+Math.PI;p.table=true;
  }else{const [x,z]=DESKS[a.role]||[1.4,3.4];const d=desk(x,z,0);p.screen=d.userData.screen;p.seat=new V(x,0,z+.64);p.ry=Math.PI}
  h.root.position.copy(p.seat);h.root.rotation.y=p.ry;
  h.root.traverse(o=>o.userData.agent=a.id);
  const tag=document.createElement('button');tag.type='button';tag.className='office3d-tag';tag.addEventListener('click',()=>bridge.select(a.id));tagBox.append(tag);p.tag=tag;
  return p;
});
const byId=Object.fromEntries(people.map(p=>[p.id,p]));

// A walk from the desk to a destination and back. The aisle keeps people clear of desks.
function goTo(p,dest,label){
  if(!p||p.trip)return;
  const aisle=p.seat.z+.75,side=p.table?p.seat.x:p.seat.x+1.2;
  const pts=[p.seat.clone(),new V(side,0,aisle),new V(1.1,0,aisle),dest.clone()];
  const curve=new THREE.CatmullRomCurve3(pts,false,'catmullrom',.1);
  p.trip={curve,time:curve.getLength()/1.5,age:0,label};
}
window.addEventListener('office:handoff',e=>{const from=byId[e.detail.from],to=byId[e.detail.to];if(from&&to)goTo(from,to.seat.clone().add(new V(.9,0,.25)),'Handing off work')});

function place(p,a,t,dt){
  const h=p.h,busy=a.busy;
  if(p.screen)p.screen.on=busy;
  if(p.trip){const tr=p.trip;tr.age+=dt;const total=tr.time*2+1.6;
    if(tr.age>=total){p.trip=null;h.root.position.copy(p.seat);h.root.rotation.y=p.ry;return}
    const back=tr.age>tr.time+1.6,u=Math.min(1,back?(total-tr.age)/tr.time:tr.age/tr.time);
    tr.curve.getPointAt(Math.max(0,u),h.root.position);
    if(u<1){const d=tr.curve.getTangentAt(Math.max(0,u));h.root.rotation.y=Math.atan2(d.x,d.z)+(back?Math.PI:0);walk(h,t)}
    else{walk(h,0);for(const[th,kn]of[h.l,h.r]){th.rotation.x=0;kn.rotation.x=0}h.hips.position.y=.93}
    return}
  sit(h,t,p.ph,busy&&!p.table?1:0);
  if(p.table&&busy){const talk=Math.max(0,Math.sin(t*1.2+p.ph));h.R[0].rotation.x=-.45-talk*.55;h.R[1].rotation.x=-1.05-talk*.5+Math.sin(t*5)*talk*.18}
}

// Camera: slow tour until the visitor drags, zooms or picks an area.
const VIEWS={all:{t:[0,.6,.2],d:23},ceo_cabin:{t:[4.9,1,-2.2],d:7},pm_area:{t:[4.6,1,2.4],d:7},meeting_room:{t:[4.6,1,2.4],d:8},delivery_dock:{t:[5,.7,-4.4],d:8},
 ui_ux:{t:[-4.6,1,-2.2],d:8},frontend:{t:[-3.2,1,-2.2],d:6.5},backend:{t:[-.8,1,-2.2],d:6.5},db_eng:{t:[-5.6,1,.8],d:6.5},ai_ml:{t:[-3.2,1,.8],d:6.5},code_review:{t:[-2.6,1,1.8],d:9},qa_lab:{t:[-3.2,1,3.6],d:6.5},devops_hub:{t:[-.8,1,3.6],d:6.5}};
const TOUR=['all','ui_ux','backend','pm_area','all','qa_lab','ceo_cabin'];
const goal={t:new V(0,.6,.2),d:23,yaw:.62,pitch:.62},now={t:goal.t.clone(),d:30,yaw:.9,pitch:.7};
let touring=true,tourAt=0,tourStep=0;
function view(name,far){const v=VIEWS[name]||VIEWS.all;goal.t.fromArray(v.t);goal.d=v.d;goal.pitch=far||name==='all'?.62:.45}
document.getElementById('dept-shortcuts')?.addEventListener('click',e=>{const c=e.target.closest('.dept-chip');if(!c)return;touring=c.dataset.dept==='all';tourAt=0;tourStep=0;view(c.dataset.dept);goal.yaw=c.dataset.dept==='all'?.62:.35});
const el=R.domElement,pointers=new Map();let moved=0,pinch=0;
el.addEventListener('pointerdown',e=>{pointers.set(e.pointerId,[e.clientX,e.clientY]);el.setPointerCapture(e.pointerId);moved=0;pinch=0});
el.addEventListener('pointermove',e=>{const prev=pointers.get(e.pointerId);if(!prev)return;const dx=e.clientX-prev[0],dy=e.clientY-prev[1];pointers.set(e.pointerId,[e.clientX,e.clientY]);moved+=Math.abs(dx)+Math.abs(dy);if(moved<6)return;touring=false;
  if(pointers.size===2){const[a,b]=[...pointers.values()],d=Math.hypot(a[0]-b[0],a[1]-b[1]);if(pinch)goal.d=THREE.MathUtils.clamp(goal.d*pinch/d,4,30);pinch=d}
  else{goal.yaw=THREE.MathUtils.clamp(goal.yaw-dx*.006,-.9,1.35);goal.pitch=THREE.MathUtils.clamp(goal.pitch+dy*.004,.2,1.25)}});
const ray=new THREE.Raycaster();
const end=e=>{if(!pointers.delete(e.pointerId))return;if(e.type==='pointerup'&&moved<6){const r=el.getBoundingClientRect();ray.setFromCamera(new THREE.Vector2((e.clientX-r.left)/r.width*2-1,-(e.clientY-r.top)/r.height*2+1),cam);const hit=ray.intersectObjects(people.map(p=>p.h.root),true)[0];if(hit)bridge.select(hit.object.userData.agent)}};
el.addEventListener('pointerup',end);el.addEventListener('pointercancel',end);
el.addEventListener('wheel',e=>{e.preventDefault();touring=false;goal.d=THREE.MathUtils.clamp(goal.d*(1+Math.sign(e.deltaY)*.1),4,30)},{passive:false});
document.getElementById('btn-cam-reset')?.addEventListener('click',()=>{touring=true;tourAt=0;tourStep=0;view('all');goal.yaw=.62});
document.getElementById('btn-cam-zoom-in')?.addEventListener('click',()=>{touring=false;goal.d=Math.max(4,goal.d*.82)});
document.getElementById('btn-cam-zoom-out')?.addEventListener('click',()=>{touring=false;goal.d=Math.min(30,goal.d*1.2)});

let w=0,hh=0;
function resize(){const r=host.getBoundingClientRect();if(r.width===w&&r.height===hh)return;w=r.width;hh=r.height;if(!w||!hh)return;R.setSize(w,hh);cam.aspect=w/hh;cam.updateProjectionMatrix()}
let on=true;
function setMode(v){on=v;window.office3dActive=v;host.classList.toggle('is-3d',v);toggle.textContent=v?'2D view':'3D view'}
toggle.addEventListener('click',()=>setMode(!on));
el.addEventListener('webglcontextlost',e=>{e.preventDefault();setMode(false);toggle.remove()});
setMode(true);

sun.shadow.mapSize.set(small?1024:2048,small?1024:2048);
const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
const tmp=new V();let last=performance.now(),elapsed=0,stroll=6;
R.setAnimationLoop(stamp=>{
  const dt=Math.min(.05,Math.max(0,(stamp-last)/1000));last=stamp;
  if(!on||!host.offsetParent||document.hidden)return;
  resize();if(!w||!hh)return;elapsed+=dt;
  const agents=bridge.agents();let working=0;
  for(const a of agents){const p=byId[a.id];if(!p)continue;if(a.busy)working++;place(p,a,elapsed,dt);p.info=a}
  // When nothing is running, someone takes a coffee break now and then.
  if(!working&&!reduce&&(stroll-=dt)<0){stroll=9;const free=people.filter(p=>!p.trip&&!p.table);goTo(free[Math.floor(Math.random()*free.length)],new V(2.3,0,-3.9),'Coffee break')}
  if(touring&&!reduce&&(tourAt+=dt)>6){tourAt=0;tourStep=(tourStep+1)%TOUR.length;view(TOUR[tourStep]);goal.yaw=TOUR[tourStep]==='all'?.62:.3}
  const k=1-Math.exp(-dt*2.2);now.t.lerp(goal.t,k);now.d+=(goal.d-now.d)*k;now.yaw+=(goal.yaw-now.yaw)*k;now.pitch+=(goal.pitch-now.pitch)*k;
  const fit=Math.max(.9,1.02/cam.aspect);
  const d=now.d*(now.d>15?fit:Math.max(1,.75/cam.aspect));
  const yaw=now.yaw+(reduce?0:Math.sin(elapsed*.13)*.06);
  cam.position.set(now.t.x+Math.sin(yaw)*Math.cos(now.pitch)*d,now.t.y+Math.sin(now.pitch)*d,now.t.z+Math.cos(yaw)*Math.cos(now.pitch)*d);cam.lookAt(now.t);
  drawScreens(elapsed);S.updateMatrixWorld();cam.updateMatrixWorld();
  // Name tags: busy and walking agents first, skip any that would overlap.
  const used=[],order=[...people].sort((a,b)=>(b.info.busy||!!b.trip)-(a.info.busy||!!a.trip));
  for(const p of order){const a=p.info;p.h.head.getWorldPosition(tmp);tmp.y+=.32;tmp.project(cam);const x=(tmp.x+1)/2*w,y=(1-tmp.y)/2*hh;
    const text=p.trip?p.trip.label:a.busy?a.task:'';const name=a.name.replace('Dr. ','').split(' ')[0];
    const label=text?`${name} · ${text.length>(small?22:36)?text.slice(0,(small?21:35))+'…':text}`:name;
    const half=(label.length*6.4+28)/2,cx=Math.min(w-half,Math.max(half,x));
    const show=tmp.z<1&&x>0&&x<w&&y>64&&y<hh-20&&!used.some(u=>Math.abs(u[0]-cx)<u[2]+half&&Math.abs(u[1]-y)<26);
    p.tag.style.display=show?'':'none';
    if(show){used.push([cx,y,half]);p.tag.style.transform=`translate(${cx}px,${y}px) translate(-50%,-100%)`;if(p.tag.dataset.label!==label){p.tag.dataset.label=label;p.tag.textContent=label}p.tag.style.setProperty('--dot',a.busy?a.color:'#94a3b8')}
  }
  const line=working?`${working} agent${working>1?'s':''} working`:'Team is idle · give a command to start';
  if(status.textContent!==line)status.textContent=line;
  R.render(S,cam);
});
}

