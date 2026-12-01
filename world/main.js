import { THREE, OrbitControls } from './vendor.js';
import { buildWorld } from './world.js';
import { root as sample, colorDistricts } from './data.js';
import { parseScan } from './import.js';
let root=sample;

const byId = id => document.getElementById(id);
const canvas = byId('world');
const path = [root];
const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 1300);
let renderer, controls, scene, pickables = [], selected = root;
let pendingFrame = 0;
let highlight, tourIndex = -1, flight = 0;
function highlightNode(node) {
  if(!scene) return;
  if(highlight) {
    scene.remove(highlight);highlight.geometry.dispose();highlight.material.dispose();highlight=null;
  }
  if(node && node!==path.at(-1)) {
    const bounds=nodeBounds(node);
    if(!bounds.isEmpty()) {
      bounds.expandByScalar(.12);
      highlight=new THREE.Box3Helper(bounds,0xffdc8f);
      scene.add(highlight);
    }
  }
  paint();
}
function nodeBounds(node) {
  const bounds=new THREE.Box3();
  for(const mesh of pickables) if(mesh.userData.node===node) bounds.expandByObject(mesh);
  return bounds;
}
function endTour() {
  cancelAnimationFrame(flight);flight=0;tourIndex=-1;
  byId('tour').textContent='Tour folders';byId('tour-next').hidden=true;
}
function tourNext() {
  if(!controls) return;
  const dir=path.at(-1);
  const stops=(dir.children||[]).filter(n=>!nodeBounds(n).isEmpty());
  if(!stops.length) return;
  tourIndex=(tourIndex+1)%stops.length;
  const node=stops[tourIndex],bounds=nodeBounds(node);
  const target=bounds.getCenter(new THREE.Vector3());
  const span=bounds.getSize(new THREE.Vector3());
  const dist=Math.max(25,Math.max(span.x,span.z)*.98/Math.min(1,camera.aspect));
  const destination=target.clone().add(new THREE.Vector3(.77,.66,.92).multiplyScalar(dist));
  const from=camera.position.clone(),look=controls.target.clone(),start=performance.now();
  cancelAnimationFrame(flight);
  function travel(now) {
    const ratio=matchMedia('(prefers-reduced-motion: reduce)').matches?1:Math.min(1,(now-start)/740);
    const t=ratio*ratio*(3-2*ratio);
    camera.position.lerpVectors(from,destination,t);controls.target.lerpVectors(look,target,t);controls.update();
    if(ratio<1) flight=requestAnimationFrame(travel);
  }
  flight=requestAnimationFrame(travel);
  highlightNode(node);
  byId('tour').textContent='End tour';byId('tour-next').hidden=false;
  byId('status').textContent=node.name+' · '+bytes(node.size)+' · '+(tourIndex+1)+' of '+stops.length;
}
byId('tour').onclick=()=>{if(tourIndex<0) tourNext();else {home();inspect(selected)}};
byId('tour-next').onclick=tourNext;
const ray = new THREE.Raycaster();
const coords = new THREE.Vector2();
const bytes = value => {
  const units = ['B','KB','MB','GB','TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1,value)) / 3));
  return (value / 1000 ** i).toLocaleString(undefined,{maximumFractionDigits:1})+' '+units[i];
};
function paint() {
  if (!pendingFrame && renderer) pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    if (scene) renderer.render(scene, camera);
  });
}
function home() {
  if (!controls) return;
  endTour();
  const factor = Math.max(1.02, 1.5 / camera.aspect);
  controls.target.set(3,2,5);
  camera.position.set(85,85,110).multiplyScalar(factor);
  controls.update();
  paint();
}
function sizeCanvas() {
  if (!renderer) return;
  const box = canvas.getBoundingClientRect();
  camera.aspect = box.width / Math.max(1,box.height);
  camera.updateProjectionMatrix();
  renderer.setSize(box.width,box.height,false);
  paint();
}
function disposeScene() {
  if (!scene) return;
  const resources = new Set();
  scene.traverse(o => {
    if (o.geometry) resources.add(o.geometry);
    for (const m of [].concat(o.material || [])) {
      Object.values(m).forEach(v => {if (v?.isTexture) resources.add(v)});
      resources.add(m);
    }
    o.shadow?.dispose();
  });
  for (const resource of resources) resource.dispose();
}
function rebuild() {
  if (!renderer) return;
  highlightNode(null);
  disposeScene();
  scene = new THREE.Scene();
  ({pickables} = buildWorld(THREE,scene,path.at(-1)));
  home();
}
function inspect(node) {
  selected = node;highlightNode(node);
  byId('contents-title').textContent=node===path.at(-1)?'Folder contents':'Files in '+path.at(-1).name;
  const directory = path.at(-1);
  byId('node-name').textContent = node.name;
  byId('node-size').textContent = bytes(node.size);
  byId('ascend').setAttribute('aria-label',node===directory?'Back to parent folder':'Back to folder');
  byId('tour').textContent=tourIndex<0?(directory.children.some(n=>n.children?.length)?'Tour folders':'Tour files'):'End tour';
  byId('ascend').disabled = path.length === 1 && selected === directory;
  const rowFor = item => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'entry'+(Array.isArray(item.children) ? ' is-folder' : '');
    row.style.setProperty('--swatch',item.color || '#72b5ca');
    if (item===selected) row.setAttribute('aria-current','true');
    for (const [cls,text] of [['entry-name',item.name],['entry-size',bytes(item.size)]]) {
      const part = document.createElement('span');
      part.className=cls; part.textContent=text; row.append(part);
    }
    const chip=document.createElement('span'); chip.className='swatch'; chip.setAttribute('aria-hidden','true'); row.prepend(chip);
    row.onpointerenter=row.onfocus=()=>highlightNode(item);
    row.onpointerleave=row.onblur=()=>highlightNode(selected);
    row.onclick=()=>openNode(item,true);
    return row;
  };
  byId('entries').replaceChildren(...[...(directory.children || [])].sort((a,b)=>b.size-a.size).map(rowFor));
  byId('breadcrumbs').replaceChildren(...path.map((item,i)=>{
    const button=document.createElement('button');
    button.textContent=item.name;
    if(i===path.length-1) button.setAttribute('aria-current','location');
    button.onclick=()=>{path.splice(i+1); navigate(true)};
    return button;
  }));
  byId('status').textContent = renderer ? (selected===directory
    ? directory.children.length+' items · '+bytes(directory.size)
    : selected.name+' · '+bytes(selected.size)) : '3D graphics unavailable · Browse the inventory by folder';
}
function navigate(focus=false) {
  rebuild();inspect(path.at(-1));
  if(focus) byId('breadcrumbs').lastElementChild?.focus({preventScroll:true});
}
function openNode(node,focus=false) {
  if (Array.isArray(node.children)) {
    const chain=[];
    function find(item) {
      chain.push(item);
      if(item===node) return true;
      if(item.children?.some(find)) return true;
      chain.pop(); return false;
    }
    if(!find(root)) return;
    path.splice(0,path.length,...chain);navigate(focus);
  } else {
    // The overview also exposes files nested below the displayed directory.
    function parentOf(folder) {
      if(folder.children?.includes(node)) return folder;
      for(const child of folder.children || []) {
        const parent=parentOf(child); if(parent) return parent;
      }
    }
    const parent=parentOf(root);
    if(parent && parent!==path.at(-1)) openNode(parent);
    inspect(node);
    if(focus) byId('entries').querySelector('[aria-current]')?.focus({preventScroll:true});
  }
}
byId('ascend').onclick=()=>{
  if(selected===path.at(-1) && path.length>1) path.pop();
  navigate(true);
};
byId('reset').onclick=()=>{home();inspect(selected)};
function hit(e) {
  const rect=canvas.getBoundingClientRect();
  coords.set((e.clientX-rect.left)/rect.width*2-1,1-(e.clientY-rect.top)/rect.height*2);
  ray.setFromCamera(coords,camera);
  return ray.intersectObjects(pickables,false)[0]?.object.userData.node;
}
try {
  renderer=new THREE.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance'});
} catch { byId('reset').disabled=true; byId('tour').hidden=true; canvas.classList.add('static-map'); }
if(renderer) {
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;
  controls=new OrbitControls(camera,canvas);
  controls.maxPolarAngle=Math.PI*.47;controls.minPolarAngle=.08;
  controls.minDistance=28; controls.maxDistance=520;
  controls.enablePan=false;
  controls.addEventListener('change',paint);
  controls.addEventListener('start',()=>cancelAnimationFrame(flight));
  sizeCanvas();
  new ResizeObserver(sizeCanvas).observe(canvas);
  const label=document.createElement('div');
  label.className='terrain-tooltip'; label.hidden=true;canvas.parentElement.append(label);
  canvas.addEventListener('pointermove',e=>{
    const node=e.buttons || e.pointerType==='touch' ? null : hit(e);
    label.hidden=!node;canvas.style.cursor=node?'pointer':e.buttons?'grabbing':'grab';
    if (!node) return;
    label.textContent=node.name+' · '+bytes(node.size);
    const r=canvas.getBoundingClientRect();
    label.style.left=Math.max(4,Math.min(e.clientX-r.left+14,r.width-label.offsetWidth-5))+'px';
    label.style.top=Math.max(2,e.clientY-r.top-label.offsetHeight-10)+'px';
  });
  canvas.addEventListener('pointerleave',()=>{label.hidden=true});
  canvas.addEventListener('pointerdown',()=>{label.hidden=true});
  let press, multi=false;
  const fingers=new Set();
  canvas.addEventListener('pointerdown',e=>{
    fingers.add(e.pointerId);multi=fingers.size>1;
    press=[e.clientX,e.clientY];
  });
  canvas.addEventListener('pointercancel',e=>{fingers.delete(e.pointerId);press=null});
  canvas.addEventListener('pointerup',e=>{
    fingers.delete(e.pointerId);
    if(!multi && e.button===0 && press && Math.hypot(e.clientX-press[0],e.clientY-press[1])<5) {
      const node=hit(e);if(node)openNode(node);
    }
    press=null;
  });
  canvas.tabIndex=0;
  canvas.addEventListener('keydown',e=>{
    const delta=camera.position.clone().sub(controls.target);
    const s=new THREE.Spherical().setFromVector3(delta);
    switch(e.key) {
      case 'ArrowLeft':s.theta-=.12;break;
      case 'ArrowRight':s.theta+=.12;break;
      case 'ArrowUp':s.phi=Math.max(controls.minPolarAngle,s.phi-.1);break;
      case 'ArrowDown':s.phi=Math.min(controls.maxPolarAngle,s.phi+.1);break;
      case '+':case '=':s.radius=Math.max(controls.minDistance,s.radius*.9);break;
      case '-':s.radius=Math.min(controls.maxDistance,s.radius*1.1);break;
      default:return;
    }
    e.preventDefault();
    camera.position.setFromSpherical(s).add(controls.target);controls.update();
  });
}
function loadVolume(volume) {
  root=volume;path.splice(0,path.length,root);
  byId('sample').hidden=volume===sample;
  canvas.classList.toggle('static-map',!renderer && volume===sample);
  document.querySelector('.legend').textContent=volume===sample
    ? 'Sample volume · Each footprint represents allocated bytes. Buildings are files. Their shared platforms are folders.'
    : 'Local scan · Footprints represent '+volume.metric+' bytes. Unlisted contents group bytes without item detail in the report.';
  navigate();
}
byId('open-scan').onclick=()=>byId('scan-file').click();
byId('sample').onclick=()=>loadVolume(sample);
byId('scan-file').onchange=async event=>{
  const file=event.target.files[0]; if(!file) return;
  try {
    if(file.size>5*1024*1024) throw Error('Choose a report smaller than 5 MB.');
    let report;
    try {report=JSON.parse(await file.text())} catch {throw Error('Choose a JSON report created by DiskInventoryY scan --json.')}
    const volume=parseScan(report); colorDistricts(volume);loadVolume(volume);
  } catch(error) {byId('status').textContent=error.message}
  finally {event.target.value=''}
};
navigate();
