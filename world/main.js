import { createTerrainRenderer } from './terrain-renderer.js';
import { bindTerrainNavigation } from './terrain-navigation.js';
import { buildWorld } from './world.js';
import { root as sample, colorDistricts } from './data.js';
import { parseScan } from './import.js';
import { scanFolder } from './folder-scan.js';
import { analyzeFolder, inventoryPath } from './analysis.js';
let root=sample;
let analysis, scanController, refreshTimer, lastHandle, selectedPath;
let visibleSizes = new Map();
function measuredSize(node) {
  const visible=visibleSizes.get(node);
  return visible!==undefined && visible!==node.size ? bytes(visible)+' matched of '+bytes(node.size) : bytes(node.size);
}
const originalNodes = new WeakMap();
function filtering() { return Boolean(byId('search').value.trim() || byId('artifacts-only').checked); }
function clearFilters() { byId('search').value='';byId('artifacts-only').checked=false;clearTimeout(refreshTimer); }
function projectedTree(current,matches) {
  if(matches.has(current)) return current;
  const children=(current.children||[]).map(n=>projectedTree(n,matches)).filter(Boolean);
  if(!children.length) return null;
  const branch={...current,children,size:children.reduce((sum,n)=>sum+n.size,0)};
  originalNodes.set(branch,current);
  return branch;
}

const byId = id => document.getElementById(id);
const canvas = byId('world');
const path = [root];
let renderer, selected = root;
let stage, entriesByNode = new Map();
let aspect = 1, eye = [85, 85, 110], target = [3, 2, 5];
let pendingFrame = 0, tourIndex = -1, flight = 0, atHome = true;

function highlightNode(node) {
  if (!renderer) return;
  const id = node === path.at(-1) ? 0 : entriesByNode.get(node) ?? 0;
  renderer.highlight(id, stage?.bounds[id]);
  paint();
}
function endTour() {
  cancelAnimationFrame(flight);flight=0;tourIndex=-1;
  byId('tour').textContent='Tour folders';byId('tour-next').hidden=true;
}
function tourNext() {
  if (!renderer) return;
  const dir = path.at(-1);
  const stops = (dir.children || []).filter(node => stage.bounds[entriesByNode.get(node)]);
  if (!stops.length) return;
  tourIndex = (tourIndex + 1) % stops.length;
  const node = stops[tourIndex], {min, max} = stage.bounds[entriesByNode.get(node)];
  const center = min.map((value, axis) => (value + max[axis]) / 2);
  const span = min.map((value, axis) => max[axis] - value);
  const distance = Math.max(25, Math.max(...span) * 0.98 / Math.min(1, aspect));
  const destination = center.map((value, axis) => value + [0.77, 0.66, 0.92][axis] * distance);
  const from = eye, look = target, start = performance.now();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  cancelAnimationFrame(flight);
  atHome = false;
  function travel(now) {
    const ratio = reducedMotion ? 1 : Math.min(1, (now - start) / 740);
    const t = ratio * ratio * (3 - 2 * ratio);
    eye = from.map((value, axis) => value + (destination[axis] - value) * t);
    target = look.map((value, axis) => value + (center[axis] - value) * t);
    updateCamera();
    flight = ratio < 1 ? requestAnimationFrame(travel) : 0;
  }
  flight = requestAnimationFrame(travel);
  highlightNode(node);
  byId('tour').textContent='End tour';byId('tour-next').hidden=false;
  byId('status').textContent=node.name+' · '+measuredSize(node)+' · '+(tourIndex+1)+' of '+stops.length;
}
byId('tour').onclick=()=>{if(tourIndex<0) tourNext();else {home();inspect(selected)}};
byId('tour-next').onclick=tourNext;
const bytes = value => {
  const units = ['B','KB','MB','GB','TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1,value)) / 3));
  return (value / 1000 ** i).toLocaleString(undefined,{maximumFractionDigits:1})+' '+units[i];
};
function paint() {
  if (!pendingFrame && renderer) pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    renderer?.render();
  });
}
function updateCamera() {
  renderer?.setCamera(eye, target);
  paint();
}
function orbit(thetaOffset, phiOffset, zoom = 1) {
  atHome = false;
  const [x, y, z] = eye.map((value, axis) => value - target[axis]);
  const distance = Math.hypot(x, y, z);
  const radius = Math.max(28, Math.min(520, distance * zoom));
  const theta = Math.atan2(x, z) - thetaOffset;
  const phi = Math.max(0.08, Math.min(Math.PI * 0.47, Math.acos(y / distance) - phiOffset));
  const horizontal = radius * Math.sin(phi);
  eye = [
    target[0] + horizontal * Math.sin(theta),
    target[1] + radius * Math.cos(phi),
    target[2] + horizontal * Math.cos(theta),
  ];
  updateCamera();
}
function placeHomeCamera() {
  const factor = Math.max(1.08, 1.28 / aspect);
  target = [3, 3.5, 5];
  eye = [85 * factor, 85 * factor, 110 * factor];
  updateCamera();
}
function home() {
  if (!renderer) return;
  endTour();
  atHome = true;
  placeHomeCamera();
}
function sizeCanvas() {
  if (!renderer) return;
  const box = canvas.getBoundingClientRect();
  const width = Math.max(1, box.width), height = Math.max(1, box.height);
  aspect = width / height;
  renderer.resize(width, height, Math.min(devicePixelRatio, 2));
  if (atHome) placeHomeCamera();
  else updateCamera();
}
function rebuild() {
  const current = path.at(-1);
  label.hidden = true;
  canvas.classList.toggle('static-map', !renderer && current === sample && !filtering());
  if (!renderer) return;
  renderer.highlight(0);
  const terrain = filtering() ? projectedTree(current, new Set(analysis.entries.map(entry => entry.node))) : current;
  stage = buildWorld(terrain || {...current, size: 0, children: []});
  entriesByNode = new Map();
  visibleSizes = new Map();
  for (const [id, visible] of stage.nodes.entries()) {
    if (!visible) continue;
    const original = originalNodes.get(visible) || visible;
    visibleSizes.set(original, visible.size);
    entriesByNode.set(original, id);
    stage.nodes[id] = original;
  }
  renderer.setWorld(stage);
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
  byId('tour').disabled = !directory.children.some(node => entriesByNode.has(node));
  byId('ascend').disabled = path.length === 1 && selected === directory;
  const chain=node===directory?path:[...path,node];
  const metric=root.metric||'allocated';
  const fraction=directory.size ? (100*node.size/directory.size).toLocaleString(undefined,{maximumFractionDigits:1}) : '0';
  const scan=root.scan||{};
  const detail=[inventoryPath(chain),node.kind==='unlisted'?'Undetailed aggregate':null,node.inferred?'Inferred folder':null,node.unreadable?'Unreadable':null,metric+' bytes',fraction+'% of '+directory.name,scan.cancelled?'Partial scan':null,scan.errors?scan.errors+' read errors':null,scan.skippedMounts?scan.skippedMounts+' skipped mounts':null,scan.skippedCloudFolders?scan.skippedCloudFolders+' skipped cloud folders':null].filter(Boolean);
  byId('selection-detail').textContent=detail.join(' · ');
  selectedPath=inventoryPath(chain);byId('copy-path').hidden=!selectedPath;
  const active=filtering();
  byId('contents-title').textContent=active?'Matching items':'Folder contents';
  byId('results-summary').textContent=active ? analysis.entries.length+' matches · '+bytes(analysis.size)+' · '+Math.round(analysis.share*100)+'% of folder' : '';
  const rowFor = entry => {
    const item=entry.node;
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
    if(active && entry.path) {
      const location=document.createElement('span'); location.className='entry-path';
      location.textContent=entry.path;row.append(location);
    }
    row.onclick=()=>openNode(item,true);
    return row;
  };
  byId('entries').replaceChildren(...analysis.entries.map(rowFor));
  byId('breadcrumbs').replaceChildren(...path.map((item,i)=>{
    const button=document.createElement('button');
    button.textContent=item.name;
    if(i===path.length-1) button.setAttribute('aria-current','location');
    button.onclick=()=>{clearFilters();path.splice(i+1); navigate(true)};
    return button;
  }));
  byId('status').textContent = renderer ? (selected===directory
    ? directory.children.length+' items · '+bytes(directory.size)
    : selected.name+' · '+bytes(selected.size)) : '3D graphics unavailable · Browse the inventory by folder';
}
function navigate(focus=false) {
  analysis=analyzeFolder(path,{query:byId('search').value,artifactsOnly:byId('artifacts-only').checked});
  rebuild();inspect(path.at(-1));
  if(focus) byId('breadcrumbs').lastElementChild?.focus({preventScroll:true});
}
function openNode(node,focus=false) {
  const wasFiltered=filtering();clearFilters();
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
    else if(wasFiltered) navigate();
    inspect(node);
    if(focus) byId('entries').querySelector('[aria-current]')?.focus({preventScroll:true});
  }
}
byId('ascend').onclick=()=>{
  if(selected===path.at(-1) && path.length>1) path.pop();
  navigate(true);
};
byId('reset').onclick=()=>{home();inspect(selected)};
function hit(event) {
  const rect = canvas.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  return stage?.nodes[renderer.pick(x, y)];
}
function setRenderer() {
  try {
    renderer = createTerrainRenderer(canvas);
    sizeCanvas();
  } catch (error) {
    renderer = null;
    console.warn('Disk terrain is unavailable.', error);
  }
  byId('reset').disabled = !renderer;
  byId('tour').hidden = !renderer;
  byId('tour-next').hidden = true;
}
setRenderer();
new ResizeObserver(sizeCanvas).observe(canvas);
const label = document.createElement('div');
label.className = 'terrain-tooltip';
label.hidden = true;
canvas.parentElement.append(label);
canvas.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  renderer = null;
  entriesByNode.clear();
  endTour();
  byId('reset').disabled = true;
  byId('tour').hidden = true;
  label.hidden = true;
  rebuild();
  inspect(selected);
});
canvas.addEventListener('webglcontextrestored', () => {
  setRenderer();
  rebuild();
  inspect(selected);
});
bindTerrainNavigation(canvas, {
  enabled: () => Boolean(renderer),
  orbit,
  zoom: scale => orbit(0, 0, scale),
  interrupt: () => cancelAnimationFrame(flight),
  activate: event => {
    const node = hit(event);
    if (node) openNode(node);
  },
  hover: event => {
    const node = event && renderer ? hit(event) : null;
    label.hidden = !node;
    canvas.style.cursor = node ? 'pointer' : 'grab';
    if (!node) return;
    label.textContent = node.name + ' · ' + measuredSize(node);
    const rect = canvas.getBoundingClientRect();
    label.style.left = Math.max(4, Math.min(event.clientX - rect.left + 14, rect.width - label.offsetWidth - 5)) + 'px';
    label.style.top = Math.max(2, event.clientY - rect.top - label.offsetHeight - 10) + 'px';
  },
});
function loadVolume(volume,handle=null) {
  lastHandle=handle;byId('rescan').hidden=!handle;
  byId('scan-progress-detail').textContent='';clearFilters();root=volume;path.splice(0,path.length,root);
  byId('sample').hidden=volume===sample;
  document.querySelector('.legend').textContent=volume===sample
    ? 'Sample volume · Each footprint represents allocated bytes. Buildings are files. Their shared platforms are folders.'
    : volume.metric==='logical'?'Folder scan · Footprints represent logical file sizes. Unlisted contents group smaller entries.': 'Local scan · Footprints represent '+volume.metric+' bytes. Unlisted contents group bytes without item detail in the report.';
  navigate();
}
byId('search').oninput=()=>{clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>navigate(),130)};
byId('artifacts-only').onchange=()=>{clearTimeout(refreshTimer);navigate()};
document.addEventListener('keydown',e=>{
  if((e.metaKey||e.ctrlKey) && e.key.toLowerCase()==='f') {
    e.preventDefault();byId('search').focus();byId('search').select();
  } else if(e.key==='Escape' && filtering()) {clearFilters();navigate()}
});
function lockScan(busy) {
  for(const id of ['choose-folder','open-scan','sample','rescan']) byId(id).disabled=busy;
  byId('stop-scan').hidden=!busy;
  byId('scan-progress').hidden=!busy;
}
async function measure(source) {
  if(scanController) return;
  scanController=new AbortController();lockScan(true);
  byId('scan-progress').removeAttribute('value');
  try {
    const volume=await scanFolder(source,{signal:scanController.signal,onProgress:p=>{
      const largest=p.top[0];
      byId('scan-progress-detail').textContent='Scanning '+p.name+' · '+p.files+' files · '+bytes(p.bytes)+(largest?' · Largest: '+largest.name:'');
    }});
    colorDistricts(volume);loadVolume(volume,source.kind==='directory'?source:null);
    const scan=volume.scan;
    byId('scan-progress-detail').textContent=(scan.cancelled?'Stopped · ':'Scanned ')+scan.files.toLocaleString()+' files · '+bytes(volume.size)+' logical'+(scan.errors?' · '+scan.errors+' read errors':'');
  } catch(e) {byId('scan-progress-detail').textContent=e.message}
  finally {scanController=null;lockScan(false)}
}
byId('choose-folder').onclick=async ()=>{
  if(!window.showDirectoryPicker){byId('folder-files').click();return}
  try {await measure(await window.showDirectoryPicker({mode:'read'}))}
  catch(e) {if(e.name==='SecurityError') byId('folder-files').click();else if(e.name!=='AbortError') byId('status').textContent=e.message}
};
byId('folder-files').onchange=async e=>{
  if(e.target.files.length) await measure(e.target.files);
  else byId('scan-progress-detail').textContent='This folder picker returned no files.';
  e.target.value='';
};
byId('stop-scan').onclick=()=>scanController?.abort();
byId('rescan').onclick=()=>{if(lastHandle) measure(lastHandle)};
byId('copy-path').onclick=async ()=>{
  try {await navigator.clipboard.writeText(selectedPath);byId('status').textContent='Path copied'}
  catch {byId('status').textContent='Select and copy the path in the inspector.'}
};
byId('open-scan').onclick=()=>byId('scan-file').click();
byId('sample').onclick=()=>loadVolume(sample);
byId('scan-file').onchange=async event=>{
  const file=event.target.files[0]; if(!file) return;
  try {
    if(file.size>5*1024*1024) throw Error('Choose a report smaller than 5 MB.');
    let report;
    try {report=JSON.parse(await file.text())} catch {throw Error('Choose a JSON report created by diy scan --json.')}
    const volume=parseScan(report); colorDistricts(volume);loadVolume(volume);
  } catch(error) {byId('status').textContent=error.message}
  finally {event.target.value=''}
};
navigate();
