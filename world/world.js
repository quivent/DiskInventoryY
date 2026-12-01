// The strip layout follows DiskInventoryY/src/treemap-layout.ts. Each strip
// occupies the fraction of its parent's footprint measured by the scanner.
function squarify(nodes, x, z, width, depth) {
  const sorted = nodes.map(node => ({ node, area: Number(node.size) || 0 }))
    .filter(entry => entry.area > 0).sort((a, b) => b.area - a.area);
  if (!sorted.length) return [];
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

const baseColor = rgb('#10232e');
const warmWhite = rgb('#e3ece4');
const palette = ['#42d1bb','#e5a460','#6baee0','#af95d9','#e68676','#9fc582'];
const TAU = 2 * Math.PI;

function rgb(value) {
  if (Array.isArray(value)) return value;
  const hex = Number.parseInt(value.slice(1),16);
  return [(hex >> 16 & 255)/255,(hex >> 8 & 255)/255,(hex & 255)/255];
}

function tint(source,target,mix) {
  return rgb(source).map((v,i)=>v+(target[i]-v)*mix);
}

// Keep geometry contiguous during construction, including large imported trees.
function buffer(stride) {
  let data = new Float32Array(16384*stride);
  let size = 0;
  return {
    append(values) {
      if(size+stride>data.length) {
        const grown = new Float32Array(data.length*2);
        grown.set(data);
        data=grown;
      }
      data.set(values,size);
      size+=stride;
    },
    finish() {return data.subarray(0,size);}
  };
}

export function buildWorld(root) {
  const positions=buffer(3), normals=buffer(3), colors=buffer(3), ids=buffer(1);
  const nodes=[null], bounds=[null], nodeIds=new Map();
  let owner=null;

  function idFor(node) {
    if(!node) return 0;
    if(nodeIds.has(node)) return nodeIds.get(node);
    const id=nodes.push(node)-1;
    bounds.push({min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]});
    nodeIds.set(node,id);
    return id;
  }

  function triangle(a,b,c,shade,id) {
    const ux=b[0]-a[0], uy=b[1]-a[1], uz=b[2]-a[2];
    const vx=c[0]-a[0], vy=c[1]-a[1], vz=c[2]-a[2];
    const nx=uy*vz-uz*vy, ny=uz*vx-ux*vz, nz=ux*vy-uy*vx;
    const length=Math.hypot(nx,ny,nz);
    if(length===0) return;
    const normal=[nx/length,ny/length,nz/length], identifier=[id];
    for(const p of [a,b,c]) {
      positions.append(p); normals.append(normal); colors.append(shade); ids.append(identifier);
      if(id) for(let k=0;k<3;k++) {
        const region=bounds[id];
        region.min[k]=Math.min(region.min[k],p[k]);
        region.max[k]=Math.max(region.max[k],p[k]);
      }
    }
  }
  function quad(a,b,c,d,shade,id) {
    triangle(a,b,c,shade,id);
    triangle(a,c,d,shade,id);
  }

  function block(x,y,z,w,h,d,shade,node) {
    const id=idFor(node), paint=rgb(shade);
    const l=x-w*.5, r=x+w*.5, n=z-d*.5, f=z+d*.5, t=y+h;
    const a=[l,y,n], b=[r,y,n], c=[r,y,f], e=[l,y,f];
    const A=[l,t,n], B=[r,t,n], C=[r,t,f], E=[l,t,f];
    quad(A,E,C,B,paint,id); quad(a,b,c,e,paint,id);
    quad(e,c,C,E,paint,id); quad(b,a,A,B,paint,id);
    quad(a,e,E,A,paint,id); quad(c,b,B,C,paint,id);
  }
  function detail(x,y,z,w,h,d,shade) {
    block(x,y-h*.5,z,w,h,d,shade,owner);
  }

  // Port of FMVision/runtime/engine/vfactory/annular-surface/surface.metal.
  // Sample its top, bottom, inner and outer charts. Rotating that same
  // Y-axis chart through +90° about X puts projector reels in the XY plane.
  function annulus(x,y,z,inner,outer,thickness,sideways,start,end,steps,shade,node) {
    const paint=rgb(shade), id=idFor(node);
    const point=(radius,height,angle)=>{
      const px=radius*Math.cos(angle), pz=radius*Math.sin(angle);
      return sideways?[x+px,y-pz,z+height]:[x+px,y+height,z+pz];
    };
    const crossSection=angle=>[
      point(inner,-thickness/2,angle),point(outer,-thickness/2,angle),
      point(outer,thickness/2,angle),point(inner,thickness/2,angle)
    ];
    let prev=crossSection(start);
    if(end-start<TAU-.00001) quad(prev[3],prev[2],prev[1],prev[0],paint,id);
    for(let i=1;i<=steps;i++) {
      const next=crossSection(start+(end-start)*i/steps);
      for(let face=0;face<4;face++) {
        const j=(face+1)%4;
        quad(prev[j],next[j],next[face],prev[face],paint,id);
      }
      prev=next;
    }
    if(end-start<TAU-.00001) quad(prev[0],prev[1],prev[2],prev[3],paint,id);
  }

  function cylinder(x,y,z,r,h,sideways,shade,node) {
    const steps = Math.max(8, Math.min(28, Math.ceil(6 * Math.sqrt(r)) * 2));
    annulus(x,y,z,0,r,h,sideways,0,TAU,steps,shade,node);
  }
  function reel(x,y,z,r,shade,node) {
    const steps = Math.max(10, Math.min(36, Math.ceil(7 * Math.sqrt(r)) * 2));
    annulus(x,y,z,r*.78,r,r*.14,true,0,TAU,steps,shade,node);
    cylinder(x,y,z,r*.30,r*.14,true,shade,node);
    for(let i=0;i<5;i++) {
      const a=i*TAU/5;
      annulus(x,y,z,r*.295,r*.785,r*.12,true,a-.17,a+.17,r<1.5?1:2,shade,node);
    }
  }
  function skylight(x,y,z,w,h,d,shade,node) {
    const id=idFor(node), paint=rgb(shade);
    const a=[x-w/2,y,z], b=[x+w/2,y,z], c=[x+w/2,y+h,z];
    const A=[a[0],a[1],z+d], B=[b[0],b[1],z+d], C=[c[0],c[1],z+d];
    triangle(c,b,a,paint,id); triangle(A,B,C,paint,id);
    quad(a,b,B,A,paint,id); quad(b,c,C,B,paint,id); quad(c,a,A,C,paint,id);
  }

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
        cylinder(cx,cy,centerZ,r*.91,r*.56,true,ink,node);
        for(const face of [-1,1]) {
          reel(cx,cy,centerZ+face*r*.33,r,trim,node);
        }
        cylinder(cx,cy,centerZ+r*.48,r*.12,r*.12,true,shade,node);
      }
    } else if(/\.(tiff?|ps[bd]|png|jpe?g|heic|exr|pmtiles|mbtiles)$/.test(kind)) {
      // Sawtooth north-light roofs, with glass planes and metal mullions.
      const bays = unit>10?3:2;
      const span = w*.82/bays, depth = d*.72, ridge = Math.min(unit*.29,5.2);
      for(let i=0;i<bays;i++) {
        const cx = x-w*.41+span*(i+.5), cz = z-depth*.5;
        skylight(cx,top,cz,span*.92,ridge,depth,tint(shade,baseColor,.48),node);
        for(let j=0;j<=3;j++) {
          skylight(cx,top+.045,cz+depth*j/3-.04,span*.93,ridge+.07,.13,trim,node);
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
        cylinder(cx,top+height*.5,cz,r,height,false,ink,node);
        cylinder(cx,top+height,cz,r*1.12,.18,false,trim,node);
        cylinder(cx,top+height+.11,cz,r*.76,.1,false,ink,node);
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
      const raw = node.color ? rgb(node.color) : parentShade || rgb(palette[index%palette.length]);
      const shade = raw.map(channel=>Math.max(0,Math.min(1,channel+((seed%7)-3)*.009)));
      const margin=Math.min(level===0?.9:.59,Math.min(bw,bd)*.09);
      if(node.children?.length && level<3 && Math.min(bw,bd)>4) {
        const h=level===0?1.9:1.05;
        block(cx,y,cz,bw,h,bd,tint(shade,baseColor,.64),node);
        block(cx,y+h,cz,bw,.16,bd,tint(shade,baseColor,.34),node);
        draw(node.children,t.x+gutter/2+margin,t.z+gutter/2+margin,bw-2*margin,bd-2*margin,y+h+.16,level+1,shade);
      } else {
        owner=node;
        tower(node,cx,cz,bw,bd,y,shade,level);
      }
    }
  }
  draw(root.children?.length?root.children:[root],-54,-43,108,86,.12,0,null);
  const idData=ids.finish();
  return {positions:positions.finish(),normals:normals.finish(),colors:colors.finish(),
    ids:idData,nodes,bounds,vertexCount:idData.length};
}
