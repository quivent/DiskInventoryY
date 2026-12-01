// The strip layout follows DiskInventoryY/src/treemap-layout.ts. Each strip
// occupies the fraction of its parent's footprint measured by the scanner.
function squarify(nodes, x, z, width, depth) {
  const sorted = nodes.map(node => ({ node, area: Number(node.size) || 0 }))
    .filter(entry => entry.area > 0).sort((a, b) => b.area - a.area);
  if (!sorted.length) {
    nodes.forEach(node => sorted.push({ node, area: 1 }));
  }
  const total = sorted.reduce((sum, entry) => sum + entry.area, 0);
  const scale = width * depth / total;
  sorted.forEach(entry => { entry.area *= scale; });
  const tiles = [];
  for (let i = 0; i < sorted.length;) {
    const vertical = width >= depth;
    const side = vertical ? depth : width;
    const worst = (sum, smallest) => Math.max(side * side * sorted[i].area / (sum * sum),
      sum * sum / (side * side * smallest));
    let j = i + 1;
    let sum = sorted[i].area;
    let ratio = worst(sum, sum);
    while (j < sorted.length) {
      const next = sum + sorted[j].area;
      const score = worst(next, sorted[j].area);
      if (score > ratio) break;
      ratio = score;
      sum = next;
      j++;
    }
    const thickness = j === sorted.length ? (vertical ? width : depth) : sum / side;
    let offset = 0;
    while (i < j) {
      const {node, area} = sorted[i++];
      const length = side * area / sum;
      tiles.push(vertical
        ? {node, x, z:z+offset, w:thickness, d:length}
        : {node, x:x+offset, z, w:length, d:thickness});
      offset += length;
    }
    if (vertical) { x += thickness; width -= thickness; }
    else { z += thickness; depth -= thickness; }
  }
  return tiles;
}

function hash(name) {
  let value = 2166136261;
  for (const character of String(name)) value = Math.imul(value ^ character.charCodeAt(0), 16777619);
  return value >>> 0;
}

export function buildWorld(THREE, scene, root) {
  const pickables = [];
  const cube = new THREE.BoxGeometry(1,1,1);
  const materials = new Map();
  const baseColor = new THREE.Color('#10232e');
  const warmWhite = new THREE.Color('#e3ece4');
  const palette = ['#42d1bb','#e5a460','#6baee0','#af95d9','#e68676','#9fc582'];
  const decorations = [];
  const color = value => value?.isColor ? value : new THREE.Color(value);
  const tint = (value, target, mix) => color(value).clone().lerp(target, mix);

  function block(x,y,z,w,h,d,shade,node) {
    const key = color(shade).getHexString();
    if (!materials.has(key)) materials.set(key, new THREE.MeshStandardMaterial({
      color:shade, roughness:0.75, metalness:0.12
    }));
    const mesh = new THREE.Mesh(cube,materials.get(key));
    mesh.scale.set(w,h,d);
    mesh.position.set(x,y+h/2,z);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    if (node) {
      mesh.userData.node = node;
      pickables.push(mesh);
    }
    scene.add(mesh);
    return mesh;
  }

  // Batch thousands of small architectural details into one draw call.
  function detail(x,y,z,w,h,d,shade) {
    if (w > 0 && h > 0 && d > 0) decorations.push([x,y,z,w,h,d,color(shade)]);
  }

  scene.background = new THREE.Color('#0b141e');
  scene.fog = new THREE.FogExp2('#0b141e',0.0032);
  scene.add(new THREE.HemisphereLight(0xe6f3ff,0x64738b,1.65));
  const sun = new THREE.DirectionalLight(0xffebce,2.45);
  sun.position.set(-45,115,64);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-86,right:86,top:80,bottom:-80,near:1,far:240});
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.00035;
  sun.shadow.normalBias = 0.08;
  scene.add(sun);
  const rim = new THREE.DirectionalLight(0x99cbff,1.1);
  rim.position.set(58,48,-75);
  scene.add(rim);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(2200,2200),
    new THREE.MeshStandardMaterial({color:0x111c28,roughness:1}));
  floor.rotation.x = -Math.PI/2;
  floor.position.y = -4.26;
  floor.receiveShadow = true;
  scene.add(floor);
  const grid = new THREE.GridHelper(760,95,0x32444f,0x32444f);
  grid.position.y = -4.24;
  grid.material.transparent = true;
  grid.material.opacity = 0.3;
  scene.add(grid);
  block(0,-4.1,0,109.3,1.45,87.3,'#101f29');
  block(0,-2.65,0,110.4,0.19,88.4,'#538384');
  block(0,-2.46,0,111,2.35,89,'#263e48');
  block(0,-0.11,0,110.3,0.21,88.3,'#34505a');

  // Engraved marks along the machine's outer frame.
  for(let x=-52; x<=52; x+=2) {
    for(const sign of [-1,1]) detail(x,.12,sign*43.65,.09,.045,x%8===0?.80:.32,'#82a6a8');
  }
  for(let z=-40; z<=40; z+=2) {
    for(const sign of [-1,1]) detail(sign*54.65,.12,z,z%8===0?.8:.32,.045,.09,'#82a6a8');
  }

  const spoolFace = new THREE.Shape();
  spoolFace.absarc(0,0,1,0,Math.PI*2,false);
  for(let i=0;i<5;i++) {
    const a = i*Math.PI*2/5;
    const hole = new THREE.Path();
    hole.absarc(Math.sin(a)*.57,Math.cos(a)*.57,.245,0,Math.PI*2,true);
    spoolFace.holes.push(hole);
  }
  const reel = new THREE.ExtrudeGeometry(spoolFace,{
    depth:.17,bevelEnabled:false,curveSegments:12
  });
  const skylightShape = new THREE.Shape();
  skylightShape.moveTo(-.5,0); skylightShape.lineTo(.5,0);
  skylightShape.lineTo(.5,1); skylightShape.closePath();
  const skylight = new THREE.ExtrudeGeometry(skylightShape,{depth:1,bevelEnabled:false});
  const drum = new THREE.CylinderGeometry(1,1,1,24);
  function fitted(geometry,x,y,z,w,h,d,shade,node) {
    const mesh = block(x,y,z,w,h,d,shade,node);
    mesh.geometry = geometry;
    mesh.position.y = y;
    return mesh;
  }

  function crown(node,x,z,w,d,top,shade,seed) {
    const unit = Math.min(w,d);
    if(unit<3.5) return;
    const ink = tint(shade,baseColor,.86);
    const trim = tint(shade,warmWhite,.38);
    const kind = node.name.toLowerCase();
    if(/\.(mov|mp4|mkv|avi|m4v|webm)$/.test(kind)) {
      // The perforated reels are cut through, with a dark film drum between
      // flanges and a small bearing at the hub.
      const radius = Math.min(w*.175,d*.29,5.1);
      const centerZ = z-d*.055;
      block(x,top,centerZ,w*.75,radius*.5,d*.42,ink,node);
      for(const side of [-1,1]) {
        const cx = x+side*w*.205, cy = top+radius*1.11;
        const r = radius*(side<0?1:.87);
        const film = fitted(drum,cx,cy,centerZ,r*.91,r*.56,r*.91,ink,node);
        film.rotation.x=Math.PI/2;
        for(const face of [-1,1]) {
          fitted(reel,cx,cy,centerZ+face*r*.33,r,r,r,trim,node);
        }
        const hub = fitted(drum,cx,cy,centerZ+r*.48,r*.12,r*.12,r*.12,shade,node);
        hub.rotation.x=Math.PI/2;
      }
    } else if(/\.(tiff?|ps[bd]|png|jpe?g|heic|exr|pmtiles|mbtiles)$/.test(kind)) {
      // Sawtooth north-light roofs, with glass planes and metal mullions.
      const bays = unit>10?3:2;
      const span = w*.82/bays, depth = d*.72, ridge = Math.min(unit*.29,5.2);
      for(let i=0;i<bays;i++) {
        const cx = x-w*.41+span*(i+.5), cz = z-depth*.5;
        fitted(skylight,cx,top,cz,span*.92,ridge,depth,tint(shade,baseColor,.48),node);
        for(let j=0;j<=3;j++) {
          fitted(skylight,cx,top+.045,cz+depth*j/3-.04,span*.93,ridge+.07,.13,trim,node);
        }
      }
    } else if(/\.(wav|flac|aiff?|mp3|m4a|ogg)$/.test(kind)) {
      const count=unit>6?11:7;
      block(x,top,z,w*.85,.35,d*.43,ink,node);
      for(let i=0;i<count;i++) {
        const t=i/(count-1);
        const amplitude=.18+.83*Math.abs(Math.sin(i*1.28+(seed%11)))*Math.sin(.28+t*2.55);
        const h = Math.min(unit*.43,6.8)*amplitude;
        block(x+(t-.5)*w*.75,top+.35,z,w*.51/count,h,d*.34,
          i%3===0?trim:shade,node);
      }
    } else if(/\.(zip|tar|dmg|gz|7z|rar|pkg)$/.test(kind)) {
      const layers=unit>8?4:3, rise=Math.min(unit*.10,1.5);
      for(let i=0;i<layers;i++) {
        const bw=w*(.77-i*.1), bd=d*(.73-i*.085);
        const cx=x-i*w*.017, cz=z-i*d*.021;
        block(cx,top+i*rise,cz,bw,rise*.84,bd,i%2===0?ink:shade,node);
        block(cx,top+i*rise+rise*.84,cz,bw,rise*.16,bd,trim,node);
      }
    } else {
      // Service buildings carry cooling drums and a staggered heat sink.
      const r = unit*.14, height = Math.min(6.3,unit*.34);
      for(let i=0;i<2;i++) {
        const cx = x+w*.24, cz=z+(i-.5)*d*.4;
        fitted(drum,cx,top+height*.5,cz,r,height,r,ink,node);
        fitted(drum,cx,top+height,cz,r*1.12,.18,r*1.12,trim,node);
        fitted(drum,cx,top+height+.11,cz,r*.76,.1,r*.76,ink,node);
      }
      block(x-w*.16,top,z,w*.43,height*.62,d*.72,ink,node);
      for(let i=0;i<7;i++) {
        block(x-w*.16,top+height*.62,z+(i-3)*d*.095,
          w*.43,height*(.30+.18*Math.sin(i*.57)),d*.045,trim,node);
      }
    }
  }

  function tower(node,x,z,w,d,y,shade,level) {
    const seed = hash(node.path || node.name);
    const short = Math.min(w,d);
    const sizeRatio = Math.min(1,Number(node.size)/Math.max(1,Number(root.size)||1));
    const height = 1.2 + 24 * Math.pow(Math.max(0,sizeRatio),0.42);
    const h = Math.min(height*(level===0?1:0.86), Math.max(2.3,short*2.9));
    block(x,y,z,w,h,d,tint(shade,baseColor,.53),node);
    const roof = tint(shade,warmWhite,0.10);
    block(x,y+h,z,w,0.21,d,roof,node);
    if(short<1.4) return;
    const band = tint(shade,warmWhite,.24);
    // Ribbon windows wrap the facades. Occasional vertical piers interrupt
    // them, giving each file a recognizable elevation from any camera angle.
    const floors = Math.max(1,Math.floor((h-.5)/1.24));
    const windowTone = tint(shade,baseColor,.79);
    for(let n=1;n<=floors;n++) {
      const wy = y + n * h / (floors+1);
      for(const s of [-1,1]) {
        detail(x,wy,z+s*(d/2+.012),w*.97,.25,.035,windowTone);
        detail(x+s*(w/2+.012),wy,z,.035,.25,d*.97,windowTone);
        if(n%3===1) {
          detail(x+w*.18,wy+.04,z+s*(d/2+.038),w*.24,.095,.025,band);
          detail(x+s*(w/2+.038),wy+.04,z-d*.14,.025,.095,d*.15,band);
        }
      }
    }
    if(short>3.7) {
      const py = y + h/2;
      for(let k=-1;k<=1;k+=2) {
        detail(x+k*w*.34,py,z+d/2+.045,.13,h,.10,shade);
        detail(x+w/2+.045,py,z+k*d*.34,.10,h,.13,shade);
      }
    }
    if(short<3.4) return;
    const top = y+h+.24;
    // A precise perimeter seam and rooftop mechanical plant.
    const edge = tint(shade,baseColor,.41);
    for (const s of [-1,1]) {
      detail(x,top,z+s*(d/2-.32),w-.52,.05,.09,edge);
      detail(x+s*(w/2-.32),top,z,.09,.05,d-.52,edge);
    }
    crown(node,x,z,w,d,top,shade,seed);
    if (short>10 && (seed%4===0 || sizeRatio>.1)) {
      const mastH = Math.min(4,h*.24);
      detail(x+w*.32,top+mastH/2,z-d*.3,.13,mastH,.13,'#a9c4c5');
      detail(x+w*.32,top+mastH,z-d*.3,.22,.2,.22,'#ffb875');
    }
  }

  function draw(nodes,x,z,w,d,y,level,parentShade) {
    const tiles = squarify(nodes,x,z,w,d);
    for(let index=0;index<tiles.length;index++) {
      const t = tiles[index], node=t.node;
      if(Math.min(t.w,t.d)<.27) continue;
      const cx=t.x+t.w/2, cz=t.z+t.d/2;
      const gutter=Math.min(level===0?.93:.50,Math.min(t.w,t.d)*.12);
      const bw=t.w-gutter, bd=t.d-gutter;
      const seed=hash(node.name);
      const raw = node.color ? color(node.color) : parentShade || color(palette[index%palette.length]);
      const shade = raw.clone().offsetHSL(((seed%11)-5)*.0015,0,((seed%7)-3)*.009);
      const margin=Math.min(level===0?.9:.59,Math.min(bw,bd)*.09);
      if(node.children?.length && level<3 && Math.min(bw,bd)>4) {
        const h=level===0?1.9:1.05;
        block(cx,y,cz,bw,h,bd,tint(shade,baseColor,.64),node);
        block(cx,y+h,cz,bw,.16,bd,tint(shade,baseColor,.34),node);
        draw(node.children,t.x+gutter/2+margin,t.z+gutter/2+margin,bw-2*margin,bd-2*margin,y+h+.16,level+1,shade);
      } else {
        tower(node,cx,cz,bw,bd,y,shade,level);
      }
    }
  }
  draw(root.children?.length?root.children:[root],-54,-43,108,86,.12,0,null);
  if(decorations.length) {
    const mat = new THREE.MeshStandardMaterial({roughness:.8,metalness:.06});
    const batch = new THREE.InstancedMesh(cube,mat,decorations.length);
    const transform = new THREE.Object3D();
    decorations.forEach(([x,y,z,w,h,d,shade],i) => {
      transform.position.set(x,y,z); transform.scale.set(w,h,d); transform.updateMatrix();
      batch.setMatrixAt(i,transform.matrix); batch.setColorAt(i,shade);
    });
    batch.receiveShadow=true;
    scene.add(batch);
  }
  return {pickables};
}
