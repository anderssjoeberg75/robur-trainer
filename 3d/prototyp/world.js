import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Water } from 'three/addons/objects/Water.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const $ = i => document.getElementById(i);
const { sin, cos, PI, max, min, abs, floor, hypot, atan2 } = Math;
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (x, a = 0, b = 1) => min(b, max(a, x));
const smooth = (a, b, x) => { x = clamp((x - a) / (b - a)); return x * x * (3 - 2 * x); };
let seed = 7; // fixed seed: the same world every time
const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const hash = (x, y) => { let h = Math.imul(x, 374761393) + Math.imul(y, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
const noise = (x, y) => { const i = floor(x), j = floor(y); let u = x - i, v = y - j; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v); return lerp(lerp(hash(i, j), hash(i + 1, j), u), lerp(hash(i, j + 1), hash(i + 1, j + 1), u), v) * 2 - 1; };
const fbm = (x, y, o = 4) => { let s = 0, a = .5; for (let k = 0; k < o; k++) { s += a * noise(x, y); x = x * 2.03 + 17.1; y = y * 2.03 + 5.3; a *= .5; } return s; };

// ---------- Track: closed 5 km loop, sampled every metre ----------
const LEN = 5000;
const shape = a => 1 + .17 * sin(2 * a + .6) + .1 * sin(3 * a + 2) + .05 * sin(5 * a);
let scale = 640;
const pts = [];
{
  const n = 40000, raw = [[shape(0), 0]]; const cum = [0];
  for (let i = 1; i <= n; i++) { const a = i / n * 2 * PI, r = shape(a); raw.push([r * cos(a), r * sin(a)]); cum.push(cum[i - 1] + hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1])); }
  scale = LEN / cum[n];
  let j = 0;
  for (let s = 0; s < LEN; s++) {
    while (cum[j + 1] * scale < s) j++;
    const t = (s / scale - cum[j]) / (cum[j + 1] - cum[j]), th = s / LEN * 2 * PI;
    pts.push({ x: lerp(raw[j][0], raw[j + 1][0], t) * scale, z: lerp(raw[j][1], raw[j + 1][1], t) * scale,
      y: 25 + 13 * cos(th) + 6 * sin(2 * th + 1) + 3.1 * sin(5 * th + .4) + 1.1 * sin(9 * th) });
  }
  for (let i = 0; i < LEN; i++) {
    const a = pts[(i + LEN - 3) % LEN], b = pts[(i + 3) % LEN], l = hypot(b.x - a.x, b.z - a.z);
    Object.assign(pts[i], { tx: (b.x - a.x) / l, tz: (b.z - a.z) / l, grade: (b.y - a.y) / l });
  }
  for (let i = 0; i < LEN; i++) { const a = pts[(i + LEN - 8) % LEN], b = pts[(i + 8) % LEN]; pts[i].curve = (a.tx * b.tz - a.tz * b.tx) / 16; }
}
const at = (s, off = 0) => {
  s = ((s % LEN) + LEN) % LEN; const i = floor(s), t = s - i, a = pts[i], b = pts[(i + 1) % LEN], o = {};
  for (const k in a) o[k] = lerp(a[k], b[k], t);
  o.x -= o.tz * off; o.z += o.tx * off; return o; // positive offset = right-hand side
};

// ---------- Terrain height field ----------
const HALF = 2200, GN = 704, CELL = 2 * HALF / GN, G1 = GN + 1;
const roadD = new Float32Array(G1 * G1).fill(999), roadY = new Float32Array(G1 * G1);
for (let s = 0; s < LEN; s += 2) {
  const p = pts[s], ci = (p.x + HALF) / CELL, cj = (p.z + HALF) / CELL, R = 72 / CELL;
  for (let j = floor(cj - R); j <= cj + R; j++) for (let i = floor(ci - R); i <= ci + R; i++) {
    const k = j * G1 + i, d = hypot(i - ci, j - cj) * CELL; if (d < roadD[k]) { roadD[k] = d; roadY[k] = p.y; }
  }
}
const qOf = (x, z) => { const a = atan2(z, x); return [hypot(x, z) / (shape(a) * scale), a]; };
const forest = (x, z) => { const [q, a] = qOf(x, z); let f = smooth(-.12, .16, fbm(x / 260 + 9, z / 260 + 3, 3)); if (q < 1 && cos(a) < -.2) f *= .06; return f * (1 - smooth(1.75, 2.15, q)); };
const base = (x, z) => {
  const [q, a] = qOf(x, z), shore = .69 + .19 * smooth(-.1, -.8, cos(a)) + .07 * noise(x / 170, z / 170);
  const land = 17 + 12 * cos(a) * smooth(.3, .9, q) + 13 * fbm(x / 210, z / 210);
  const ridge = 1 - abs(fbm(x / 640 + 4, z / 640 + 8, 5)) * 2.1;
  let h = lerp(-9, max(2.2, land), smooth(shore - .13, shore + .15, q));
  return h + smooth(1.12, 2.7, q) * (60 + 400 * ridge * ridge) + smooth(1.3, 2, q) * 26 * fbm(x / 90, z / 90);
};
const H = new Float32Array(G1 * G1);
for (let j = 0; j < G1; j++) for (let i = 0; i < G1; i++) {
  const k = j * G1 + i, h = base(i * CELL - HALF, j * CELL - HALF);
  H[k] = roadD[k] < 72 ? lerp(roadY[k] - .3, h, smooth(11, 70, roadD[k])) : h;
}
const sample = (A, x, z) => { const u = clamp((x + HALF) / CELL, 0, GN - .001), v = clamp((z + HALF) / CELL, 0, GN - .001), i = floor(u), j = floor(v), k = j * G1 + i, a = u - i, b = v - j;
  // same triangle split as the mesh, so objects sit exactly on the ground
  return a + b < 1 ? A[k] + (A[k + 1] - A[k]) * a + (A[k + G1] - A[k]) * b : A[k + G1 + 1] + (A[k + G1] - A[k + G1 + 1]) * (1 - a) + (A[k + 1] - A[k + G1 + 1]) * (1 - b); };
const ground = (x, z) => sample(H, x, z), toRoad = (x, z) => sample(roadD, x, z);

// ---------- Renderer ----------
const renderer = new THREE.WebGLRenderer({ canvas: $('c'), antialias: true, powerPreference: 'high-performance' });
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(58, 1, .2, 9000);
scene.fog = new THREE.FogExp2(0xffffff, .0003);
const sun = new THREE.DirectionalLight(0xffffff, 3), hemi = new THREE.HemisphereLight(0xffffff, 0x4a5a30, 1);
sun.castShadow = true; Object.assign(sun.shadow.camera, { left: -95, right: 95, top: 95, bottom: -95, near: 10, far: 700 });
sun.shadow.bias = -.0004; sun.shadow.normalBias = .12; scene.add(sun, sun.target, hemi);
const time = { value: 0 };

// ---------- Sky ----------
const skyMat = new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { top: { value: new THREE.Color() }, hor: { value: new THREE.Color() }, sunC: { value: new THREE.Color() }, sd: { value: V(0, 1, 0) }, cover: { value: .5 }, time },
  vertexShader: `varying vec3 d;void main(){d=position;vec4 p=projectionMatrix*mat4(mat3(modelViewMatrix))*vec4(position,1.);gl_Position=p.xyww;}`,
  fragmentShader: `varying vec3 d;uniform vec3 top,hor,sunC,sd;uniform float cover,time;
  float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
  float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
  float f5(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*n(p);p=p*2.07+vec2(3.1,7.7);a*=.5;}return s;}
  void main(){vec3 r=normalize(d);float y=max(r.y,0.),m=max(dot(r,sd),0.);
  vec3 c=mix(hor,top,pow(smoothstep(0.,.75,y),.62));c+=sunC*(pow(m,6.)*.16+pow(m,60.)*.35+smoothstep(.99955,.9998,m)*14.);
  vec2 p=r.xz/(y+.13)*1.25+time*.004;float k=f5(p),l=f5(p+sd.xz*.16);
  float a=smoothstep(cover,cover+.22,k)*smoothstep(.015,.16,y);
  vec3 cl=mix(hor*.72+top*.12,vec3(1.)*.55+sunC*.62,clamp(.55+(k-l)*3.2,0.,1.));cl+=sunC*pow(m,10.)*.4;
  c=mix(c,cl,a*.9);gl_FragColor=vec4(c,1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  }` });
const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), skyMat); sky.frustumCulled = false; sky.renderOrder = -1; scene.add(sky);

// ---------- Procedural textures ----------
const canvasTex = (w, h, draw, srgb = true) => { const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h); const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = renderer.capabilities.getMaxAnisotropy(); if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t; };
const speckle = (x, w, h, n, lo, hi, a, r = 2) => { for (let i = 0; i < n; i++) { const g = lo + rnd() * (hi - lo) | 0; x.fillStyle = `rgba(${g},${g},${g},${a})`; x.fillRect(rnd() * w, rnd() * h, 1 + rnd() * r, 1 + rnd() * r); } };
const grassTex = canvasTex(512, 512, (x, w, h) => { x.fillStyle = '#dcdcdc'; x.fillRect(0, 0, w, h); speckle(x, w, h, 26000, 130, 255, .35, 3); });
const roadTex = canvasTex(512, 1024, (x, w, h) => {
  x.fillStyle = '#5d6064'; x.fillRect(0, 0, w, h); speckle(x, w, h, 60000, 45, 150, .3, 2);
  x.fillStyle = 'rgba(35,37,40,.17)'; for (const u of [.17, .36, .62, .81]) x.fillRect(u * w - 24, 0, 48, h);
  x.fillStyle = '#e9e9e2'; x.fillRect(w / 2 - 5, 0, 10, h * .34); // centre dash
  for (let y = 0; y < h; y += h / 4) { x.fillRect(20, y, 8, h / 8); x.fillRect(w - 28, y, 8, h / 8); }
  speckle(x, w, h, 9000, 80, 110, .5, 2);
});
const gravelTex = canvasTex(256, 256, (x, w, h) => { x.fillStyle = '#978d7c'; x.fillRect(0, 0, w, h); speckle(x, w, h, 16000, 70, 210, .4, 3); });

// ---------- Terrain mesh, split in chunks so off-screen parts are skipped ----------
{
  const col = new Float32Array(G1 * G1 * 3), nor = new Float32Array(G1 * G1 * 3), c = new THREE.Color(), t = new THREE.Color();
  const C = s => new THREE.Color(s), gA = C('#6d8a38'), gB = C('#8c9c46'), dry = C('#c0a856'), wood = C('#3f5226'), rock = C('#77736c'), snow = C('#f1f5fa'), sand = C('#b7a57f'), bed = C('#33443c');
  for (let j = 0; j < G1; j++) for (let i = 0; i < G1; i++) {
    const k = j * G1 + i, x = i * CELL - HALF, z = j * CELL - HALF, h = H[k];
    const dx = H[j * G1 + min(GN, i + 1)] - H[j * G1 + max(0, i - 1)], dz = H[min(GN, j + 1) * G1 + i] - H[max(0, j - 1) * G1 + i], l = hypot(dx, 2 * CELL, dz);
    nor.set([-dx / l, 2 * CELL / l, -dz / l], k * 3); const up = 2 * CELL / l;
    c.copy(gA).lerp(gB, clamp(.5 + noise(x / 38, z / 38) * .6)); c.lerp(dry, smooth(.1, .3, fbm(x / 190 + 40, z / 190, 2)) * .75 * smooth(12, 24, roadD[k]));
    c.lerp(wood, forest(x, z) * .85 * smooth(9, 22, roadD[k])); c.lerp(rock, smooth(.86, .7, up + noise(x / 25, z / 25) * .05)); c.lerp(rock, smooth(170, 260, h + 40 * noise(x / 60, z / 60)) * .8);
    c.lerp(snow, smooth(265, 330, h + 45 * noise(x / 70, z / 70)) * smooth(.55, .75, up)); c.lerp(sand, smooth(2.1, 1, h)); c.lerp(bed, smooth(.2, -2, h));
    col.set([c.r, c.g, c.b], k * 3);
  }
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, map: grassTex }), S = 64;
  for (let cj = 0; cj < GN; cj += S) for (let ci = 0; ci < GN; ci += S) {
    const p = [], n = [], q = [], uv = [], ix = [], w = S + 1;
    for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
      const k = (cj + j) * G1 + ci + i, x = (ci + i) * CELL - HALF, z = (cj + j) * CELL - HALF;
      p.push(x, H[k], z); n.push(nor[k * 3], nor[k * 3 + 1], nor[k * 3 + 2]); q.push(col[k * 3], col[k * 3 + 1], col[k * 3 + 2]); uv.push(x / 7, z / 7);
      if (i < S && j < S) { const a = j * w + i; ix.push(a, a + w, a + 1, a + 1, a + w, a + w + 1); }
    }
    const g = new THREE.BufferGeometry(); for (const [nm, arr, s] of [['position', p, 3], ['normal', n, 3], ['color', q, 3], ['uv', uv, 2]]) g.setAttribute(nm, new THREE.Float32BufferAttribute(arr, s));
    g.setIndex(ix); const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m);
  }
  // pale mountain silhouettes beyond the terrain
  for (const [r, hh, f] of [[4300, 620, 3.1], [6200, 1050, 2.2]]) {
    const p = [], ix = [], n = 260;
    for (let i = 0; i <= n; i++) { const a = i / n * 2 * PI, y = hh * (.42 + .75 * abs(fbm(cos(a) * f + r, sin(a) * f + 5, 5)) * 2); p.push(cos(a) * r, -60, sin(a) * r, cos(a) * r, y, sin(a) * r); if (i < n) { const k = i * 2; ix.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); } }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix);
    scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: '#5d7185', side: THREE.DoubleSide })));
  }
}

// ---------- Road ----------
const ribbon = (half, dy, mat, vs) => {
  for (let c = 0; c < LEN; c += 250) {
    const p = [], n = [], uv = [], ix = [];
    for (let s = 0; s <= 250; s += 2) {
      const o = pts[(c + s) % LEN];
      for (const e of [-1, 1]) { p.push(o.x - o.tz * half * e, o.y + dy, o.z + o.tx * half * e); n.push(0, 1, 0); uv.push((e + 1) / 2 * (vs > 5 ? 1 : half / 1.5), (c + s) / vs); }
      if (s < 250) { const k = s; ix.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(ix);
    const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m);
  }
};
const DS = THREE.DoubleSide;
ribbon(4.5, -.06, new THREE.MeshLambertMaterial({ map: gravelTex, side: DS }), 3);
ribbon(3.6, 0, new THREE.MeshStandardMaterial({ map: roadTex, roughness: .88, side: DS }), 10);

// ---------- Vegetation ----------
const paint = (g, fn) => { g = g.index ? g.toNonIndexed() : g; g.deleteAttribute('uv'); const p = g.attributes.position, a = [], c = new THREE.Color(); for (let i = 0; i < p.count; i++) { fn(c, p.getX(i), p.getY(i), p.getZ(i)); a.push(c.r, c.g, c.b); } g.setAttribute('color', new THREE.Float32BufferAttribute(a, 3)); return g; };
const flat = s => c => c.set(s);
const spruce = hi => {
  const L = hi ? 8 : 4, S = hi ? 12 : 6, parts = [paint(new THREE.CylinderGeometry(.1, .2, 2, hi ? 7 : 4, 1, true).translate(0, 1, 0), flat('#4b3826'))], dark = new THREE.Color('#1c3018'), lite = new THREE.Color('#577638');
  for (let l = 0; l < L; l++) {
    const f = l / L, y0 = .8 + f * 8.6, r = 2.1 * (1 - f) ** .85 + .22, hh = 10.6 / L + 1.2, g = new THREE.ConeGeometry(r, hh, S, hi ? 2 : 1, true).translate(0, y0 + hh / 2, 0), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) { const x = p.getX(i), z = p.getZ(i), rr = hypot(x, z); if (rr < .01) continue; const k = Math.round(atan2(z, x) / (2 * PI) * S + S) % S, j = (k % 2 ? 1.17 : .77) * (.92 + .16 * hash(k, l)); p.setXYZ(i, x * j, p.getY(i) - (k % 2 ? .32 : -.12) * rr / r, z * j); }
    g.rotateY(l * 1.3); g.computeVertexNormals();
    parts.push(paint(g, (c, x, y, z) => c.copy(dark).lerp(lite, clamp(hypot(x, z) / r * .75 + f * .2))));
  }
  return mergeGeometries(parts);
};
const blob = (x, y, z, r, sy, hi, a, b) => {
  const g = new THREE.IcosahedronGeometry(r, hi ? 2 : 1), p = g.attributes.position;
  for (let i = 0; i < p.count; i++) { const X = p.getX(i), Y = p.getY(i), Z = p.getZ(i), n = 1 + .3 * noise(X * 2.6 / r + x * 9 + 50, Y * 2.6 / r + Z * 2.1 / r + 50); p.setXYZ(i, X * n, Y * n * sy, Z * n); }
  // smooth radial normals give soft, leafy shading
  const n = g.attributes.normal; for (let i = 0; i < p.count; i++) { const v = V(p.getX(i), p.getY(i) / sy, p.getZ(i)).normalize(); n.setXYZ(i, v.x, v.y, v.z); }
  const A = new THREE.Color(a), B = new THREE.Color(b);
  return paint(g.translate(x, y, z), (c, X, Y, Z) => c.copy(A).lerp(B, clamp((Y - y) / (r * sy) * .5 + .5 + .22 * noise(X * 5 + 9, Z * 5 + Y * 4))));
};
const birch = hi => mergeGeometries([paint(new THREE.CylinderGeometry(.07, .17, 6, hi ? 8 : 4, hi ? 14 : 1, true).translate(0, 3, 0), (c, x, y) => c.set(hash(floor(y * 6), floor(x * 20)) > .74 ? '#3a3835' : '#e4e1d8')),
  ...[[0, 6.4, 0, 1.5, 1.25], [.8, 5.1, .3, 1.15, 1], [-.75, 5.3, -.4, 1.2, 1], [.1, 4.4, -.8, .95, .9], [-.2, 4.5, .8, 1, .9], [.1, 7.8, .1, .9, 1.2]].slice(0, hi ? 6 : 3).map(b => blob(...b, hi, '#4b6b22', '#a8b94a'))]);
const pine = hi => mergeGeometries([paint(new THREE.CylinderGeometry(.13, .27, 9, hi ? 8 : 4, 5, true).translate(0, 4.5, 0), (c, x, y) => c.set('#5e4633').lerp(new THREE.Color('#b8713f'), smooth(3, 6, y))),
  ...[[0, 10, 0, 1.6, .6], [1.1, 8.7, .4, 1.25, .5], [-1.15, 8.9, -.3, 1.3, .5], [.2, 7.7, -1.1, 1, .45], [-.2, 9.4, 1, 1.1, .5]].slice(0, hi ? 5 : 3).map(b => blob(...b, hi, '#26401f', '#6b8a45'))]);
const sway = (mat, k, up) => { mat.onBeforeCompile = s => { s.uniforms.uT = time; s.vertexShader = 'uniform float uT;\n' + s.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
  float sw=sin(uT*1.7+instanceMatrix[3].x*.13+instanceMatrix[3].z*.09)+.4*sin(uT*4.3+instanceMatrix[3].x);transformed.x+=sw*${k}*position.y*position.y;transformed.z+=sw*${k * .6}*position.y*position.y;`);
  if (up) s.fragmentShader = s.fragmentShader.replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal=normalize(vNormal);'); }; mat.customProgramCacheKey = () => 'sway' + k + up; return mat; };
const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), E = new THREE.Euler(), tint = new THREE.Color();
const chunks = [], houses = [];
const instanced = (geo, mat, list) => {
  const m = new THREE.InstancedMesh(geo, mat, list.length);
  list.forEach((t, i) => { M.compose(V(t[0], t[1], t[2]), Q.setFromEuler(E.set(t[6] || 0, t[4], 0)), V(t[3], t[3] * (t[7] || 1), t[3])); m.setMatrixAt(i, M); m.setColorAt(i, t[5].isColor ? t[5] : tint.setScalar(t[5])); });
  m.computeBoundingSphere(); m.receiveShadow = true; scene.add(m); return m;
};
for (const [s, side, d] of [[90, 1, 30], [330, -1, 34], [980, 1, 28], [1650, 1, 32], [2130, 1, 26], [2420, -1, 30], [2700, 1, 27], [3300, -1, 33], [3980, 1, 30], [4550, -1, 31]]) { const p = at(s, side * d); houses.push({ ...p, r: atan2(p.tx, p.tz) + PI / 2 + (rnd() - .5) * .5, k: rnd() }); }
{
  const geos = [spruce, birch, pine].map(f => [f(true), f(false)]), mat = sway(new THREE.MeshLambertMaterial({ vertexColors: true, side: DS }), .0007, false), cells = new Map(), STEP = 7.6;
  for (let gx = -1750; gx < 1750; gx += STEP) for (let gz = -1750; gz < 1750; gz += STEP) {
    const x = gx + rnd() * STEP, z = gz + rnd() * STEP, u = rnd(), kind = rnd(), sz = rnd(), ro = rnd();
    const d = toRoad(x, z), f = forest(x, z); if (d < 8.5 || u > f * .92 + .012) continue;
    const y = ground(x, z); if (y < 1.6 || y > 215) continue;
    if (hypot(ground(x + 4, z) - y, ground(x, z + 4) - y) > 3.6 || houses.some(h => hypot(h.x - x, h.z - z) < 17)) continue;
    const edge = f < .75 || d < 22, type = kind < (edge ? .42 : .1) ? 1 : kind < .62 ? 2 - (kind > .45 ? 0 : 2) : 0;
    const key = floor((x + 2100) / 300) + ',' + floor((z + 2100) / 300) + ',' + type; if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push([x, y - .15, z, .75 + sz * .75, ro * 6.28, .78 + ro * .4]);
  }
  for (const [key, list] of cells) { const t = +key.split(',')[2], hi = instanced(geos[t][0], mat, list), lo = instanced(geos[t][1], mat, list); hi.castShadow = true; hi.visible = false; chunks.push({ hi, lo, c: hi.boundingSphere.center, r: hi.boundingSphere.radius }); }
}
const grass = [];
{ // grass and flowers follow the roadside, in 50 m pieces
  const tri = (n, h, w, top, bot, spread) => { const p = [], c = [], nn = [], a = new THREE.Color(bot), b = new THREE.Color(top); for (let i = 0; i < n; i++) { const r = rnd() * spread, t = rnd() * 6.28, q = rnd() * 6.28, x = cos(t) * r, z = sin(t) * r, hh = h * (.6 + rnd() * .6), l = hh * .4; p.push(x - cos(q) * w, 0, z - sin(q) * w, x + cos(q) * w, 0, z + sin(q) * w, x + sin(q) * l, hh, z - cos(q) * l); c.push(...a, ...a, ...b); nn.push(0, 1, 0, 0, 1, 0, 0, 1, 0); } const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nn, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(c, 3)); return g; };
  const flower = mergeGeometries([tri(5, .5, .012, '#6f8a35', '#4c6626', .16), ...[0, 1, 2, 3].map(i => { const g = paint(new THREE.IcosahedronGeometry(.05, 0), flat('#ffffff')); g.translate(cos(i * 1.7) * .13, .42 + .06 * i, sin(i * 1.7) * .13); return g; })]);
  const tuft = tri(16, .55, .022, '#b3bd62', '#536b2a', .42), mat = sway(new THREE.MeshLambertMaterial({ vertexColors: true, side: DS }), .1, true), fc = ['#ffffff', '#8d7bea', '#ffd84a', '#f08fc0'].map(s => new THREE.Color(s));
  for (let c = 0; c < LEN; c += 50) {
    const a = [], b = [];
    for (let i = 0; i < 1150; i++) {
      const side = rnd() < .5 ? -1 : 1, off = side * (4.5 + rnd() ** 1.7 * 15), p = at(c + rnd() * 50, off), y = ground(p.x, p.z), r = rnd(); if (y < .8) continue;
      const patch = noise(p.x / 14, p.z / 14); (r < .035 + .1 * max(0, patch) ? b : a).push([p.x, y - .02, p.z, .65 + rnd() * .8, rnd() * 6.28, r < .035 + .1 * max(0, patch) ? fc[floor((noise(p.x / 45, p.z / 45) * .5 + .5) * 3.99)] : .8 + rnd() * .4]);
    }
    for (const m of [a.length && instanced(tuft, mat, a), b.length && instanced(flower, mat, b)]) if (m) { m.visible = false; grass.push({ m, s: c + 25 }); }
  }
}
{ // rocks and roadside posts
  const g = blob(0, 0, 0, .8, .65, false, '#6e6d69', '#a3a19a'), rocks = [], posts = [];
  for (let i = 0; i < 1500; i++) { const p = at(rnd() * LEN, (rnd() < .5 ? -1 : 1) * (8 + rnd() * 48)), y = ground(p.x, p.z); if (y > -.5 && toRoad(p.x, p.z) > 7) rocks.push([p.x, y, p.z, .3 + rnd() ** 3 * 2.4, rnd() * 6, .8 + rnd() * .35]); }
  const rm = instanced(g, new THREE.MeshLambertMaterial({ vertexColors: true }), rocks); rm.castShadow = true;
  const pg = mergeGeometries([paint(new THREE.BoxGeometry(.11, 1, .06).translate(0, .5, 0), (c, x, y) => c.set('#f3f3ee')), paint(new THREE.BoxGeometry(.115, .2, .066).translate(0, .8, 0), flat('#23262a')), paint(new THREE.BoxGeometry(.06, .11, .08).translate(0, .8, 0), flat('#ffb14d'))]);
  for (let s = 0; s < LEN; s += 50) for (const e of [-4.7, 4.7]) { const p = at(s, e); posts.push([p.x, p.y - .3, p.z, 1.1, atan2(p.tx, p.tz), 1]); }
  instanced(pg, new THREE.MeshLambertMaterial({ vertexColors: true }), posts).castShadow = true;
}
{ // red cottages with white trim
  const box = (w, h, d, x, y, z, c) => paint(new THREE.BoxGeometry(w, h, d).translate(x, y, z), flat(c)), parts = [box(8, 3.2, 5.6, 0, 1.3, 0, '#8e2c20'), box(8.3, 1.4, 5.9, 0, -.7, 0, '#77746e')];
  const gable = new THREE.BufferGeometry(); gable.setAttribute('position', new THREE.Float32BufferAttribute([4, 2.9, 2.8, 4, 2.9, -2.8, 4, 5.3, 0, -4, 2.9, -2.8, -4, 2.9, 2.8, -4, 5.3, 0], 3)); gable.setAttribute('uv', new THREE.Float32BufferAttribute(12, 2)); gable.computeVertexNormals(); parts.push(paint(gable, flat('#8e2c20')));
  for (const e of [-1, 1]) { parts.push(paint(new THREE.BoxGeometry(9, .16, 4.1).rotateX(e * .7).translate(0, 4.17, e * 1.55), flat('#4a4745')));
    for (const x of [-4.02, 4.02]) parts.push(box(.2, 3.2, .2, x, 1.3, e * 2.82, '#f1eee6'));
    for (const x of [-2.6, 2.6]) parts.push(box(1.3, 1.35, .1, x, 1.55, e * 2.82, '#f1eee6'), box(1.02, 1.07, .12, x, 1.55, e * 2.83, '#2c3a47'), box(.07, 1.07, .14, x, 1.55, e * 2.83, '#f1eee6')); parts.push(box(1.15, 2.2, .12, 0, .8, e * 2.82, '#f1eee6'), box(.92, 2.05, .14, 0, .8, e * 2.83, '#35513f')); }
  parts.push(box(.8, 1.6, .8, 1.6, 5.4, .3, '#8a4a38'));
  const m = instanced(mergeGeometries(parts), new THREE.MeshLambertMaterial({ vertexColors: true }), houses.map(h => [h.x, ground(h.x, h.z) + .5, h.z, .95 + h.k * .35, h.r, 1])); m.castShadow = true;
}

// ---------- Lake ----------
const wn = canvasTex(256, 256, (x, w, h) => {
  const im = x.createImageData(w, h), f = (a, b) => { let s = 0; for (const [p, q, k, o] of [[1, 2, 1, 0], [3, -1, .8, 1], [-4, 3, .6, 2], [5, 6, .4, 4], [-9, 4, .25, 3], [8, -11, .2, 5], [15, 9, .1, 1]]) s += k * sin((a * p + b * q) / w * 2 * PI + o + sin((a * q - b * p) / w * 2 * PI) * .8); return s; };
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const v = V((f(i - 1, j) - f(i + 1, j)) * 2.6, (f(i, j - 1) - f(i, j + 1)) * 2.6, 1).normalize(), k = (j * w + i) * 4; im.data.set([v.x * 127 + 128, v.y * 127 + 128, v.z * 127 + 128, 255], k); }
  x.putImageData(im, 0, 0); }, false);
const lakeG = new THREE.CircleGeometry(scale * 1.15, 64);
const water = new Water(lakeG, { textureWidth: 768, textureHeight: 768, waterNormals: wn, sunDirection: V(0, 1, 0), sunColor: 0xffffff, waterColor: 0x0c2f38, distortionScale: 2.2, fog: true });
water.rotation.x = -PI / 2; water.material.uniforms.size.value = 2.2; scene.add(water);
const mirror = water.onBeforeRender, calm = new THREE.Mesh(lakeG, new THREE.MeshStandardMaterial({ color: '#1d4a57', roughness: .12, metalness: .3 })); calm.rotation.x = -PI / 2; scene.add(calm);
water.onBeforeRender = (...a) => { const g = grass.filter(o => o.m.visible); g.forEach(o => o.m.visible = false); mirror.apply(water, a); g.forEach(o => o.m.visible = true); };

// ---------- Cyclists ----------
const UP = V(0, 1, 0);
const place = (m, a, b) => { m.position.copy(a).add(b).multiplyScalar(.5); const d = b.clone().sub(a), l = d.length(); m.quaternion.setFromUnitVectors(UP, d.divideScalar(l)); m.scale.y = l; return m; };
const std = (c, r = .6, m = 0) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
const makeRider = (jersey, frame) => {
  const root = new THREE.Group(), lean = new THREE.Group(); root.add(lean);
  const J = std(jersey, .75), K = std('#15181f', .7), SK = std('#c98e6b', .65), F = std(frame, .25, .35), B = std('#101114', .5, .2), W = std('#f4f4f2', .4), add = (g, m, p = lean) => { const o = new THREE.Mesh(g, m); o.castShadow = true; p.add(o); return o; };
  const tube = (a, b, r, m, r2 = r, p = lean) => place(add(new THREE.CylinderGeometry(r2, r, 1, 12), m, p), V(...a), V(...b)), ball = (p, r, m, s = [1, 1, 1], par = lean) => { const o = add(new THREE.SphereGeometry(r, 20, 14), m, par); o.position.set(...p); o.scale.set(...s); return o; };
  const bb = [0, .28, 0], st = [0, .8, -.17], hd = [0, .86, .41], hb = [0, .7, .45];
  tube(bb, st, .018, F); tube(st, [0, .97, -.215], .014, B); tube(st, hd, .018, F); tube(bb, hb, .024, F); tube(hd, hb, .022, F);
  for (const e of [-1, 1]) { tube([e * .05, .34, -.42], [e * .02, .76, -.16], .009, F); tube([e * .05, .34, -.42], [e * .03, .28, 0], .011, F); tube([e * .045, .34, .57], [e * .035, .7, .45], .012, F);
    tube([e * .19, .93, .47], [e * .2, .95, .56], .015, B); const drop = add(new THREE.TorusGeometry(.065, .013, 8, 14, PI), B); drop.position.set(e * .2, .885, .54); drop.rotation.y = -PI / 2; drop.rotation.z = 0; }
  tube([-.2, .93, .47], [.2, .93, .47], .014, B); tube(hd, [0, .93, .47], .016, B); ball([0, .985, -.2], .1, B, [.62, .24, 1.35]);
  const wheels = [-.42, .57].map(z => { const w = new THREE.Group(); w.position.set(0, .34, z); lean.add(w); const t = add(new THREE.TorusGeometry(.325, .014, 10, 44), B, w); t.rotation.y = PI / 2; const r = add(new THREE.TorusGeometry(.297, .02, 8, 44), std('#23262c', .3, .4), w); r.rotation.y = PI / 2; r.scale.z = .55; for (let i = 0; i < 9; i++) { const a = i / 9 * 2 * PI; tube([0, 0, 0], [0, cos(a) * .3, sin(a) * .3], .0022, W, .0022, w); } tube([-.05, 0, 0], [.05, 0, 0], .02, B, .02, w); return w; });
  const crank = new THREE.Group(); crank.position.set(...bb); lean.add(crank); const ring = add(new THREE.TorusGeometry(.09, .008, 6, 28), W, crank); ring.rotation.y = PI / 2; ring.position.x = -.055;
  tube([-.075, 0, 0], [-.075, .17, 0], .012, B, .01, crank); tube([.075, 0, 0], [.075, -.17, 0], .012, B, .01, crank);
  // torso: lofted along a bent spine
  { const sp = [[1.0, -.25, .07, .06], [1.03, -.22, .15, .1], [1.1, -.13, .155, .115], [1.2, -.01, .15, .112], [1.31, .12, .17, .118], [1.39, .22, .185, .11], [1.43, .29, .15, .085], [1.455, .33, .07, .055]], N = 20, p = [], ix = [];
    sp.forEach(([y, z, rx, rn], i) => { const a = sp[max(0, i - 1)], b = sp[min(sp.length - 1, i + 1)], l = hypot(b[0] - a[0], b[1] - a[1]), ny = (b[1] - a[1]) / l, nz = -(b[0] - a[0]) / l; for (let k = 0; k <= N; k++) { const t = k / N * 2 * PI; p.push(cos(t) * rx, y + sin(t) * rn * ny, z + sin(t) * rn * nz); if (i < sp.length - 1 && k < N) { const q = i * (N + 1) + k; ix.push(q, q + 1, q + N + 1, q + 1, q + N + 2, q + N + 1); } } });
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix); g.computeVertexNormals(); const jm = J.clone(); jm.side = DS; add(g, jm); }
  ball([0, 1.03, -.2], .155, K, [1.02, .82, .95]); for (const e of [-1, 1]) { ball([e * .175, 1.385, .24], .075, J); tube([e * .185, 1.38, .25], [e * .225, 1.17, .37], .06, J, .046); tube([e * .225, 1.17, .37], [e * .2, .985, .54], .04, SK, .03); ball([e * .225, 1.17, .37], .044, SK); ball([e * .2, .975, .555], .042, K, [.8, .8, 1.3]); }
  const head = new THREE.Group(); lean.add(head); tube([0, 1.42, .3], [0, 1.53, .37], .055, SK, .05, head); ball([0, 1.575, .4], .095, SK, [.85, 1.1, 1], head); ball([0, 1.63, .38], .122, W, [.86, .72, 1.2], head); for (const e of [-1, 0, 1]) ball([e * .05, 1.695 - abs(e) * .012, .36], .05, B, [.22, .35, 2], head); ball([0, 1.585, .475], .06, B, [1.15, .4, .6], head);
  const legs = [-1, 1].map(e => ({ e, th: add(new THREE.CylinderGeometry(.056, .088, 1, 14), K), sh: add(new THREE.CylinderGeometry(.034, .056, 1, 14), SK), so: add(new THREE.CylinderGeometry(.036, .042, 1, 12), W), kn: ball([0, 0, 0], .058, SK), ft: ball([0, 0, 0], .05, W, [.85, .75, 2.5]), hp: ball([e * .085, 1, -.15], .098, K) }));
  let ph = rnd() * 6, wa = 0;
  return { root, update(s, off, v, cad, dt) {
    const p = at(s, off); root.position.set(p.x, p.y, p.z); root.rotation.set(-Math.atan(p.grade), atan2(p.tx, p.tz), 0, 'YXZ');
    lean.rotation.z = clamp(v * v * p.curve / 9.81, -.45, .45) + sin(ph) * .012 * (cad > 5); wa = (wa + v * dt / .34) % (2 * PI); wheels.forEach(w => w.rotation.x = wa); ph = (ph + cad / 60 * 2 * PI * dt) % (2 * PI); crank.rotation.x = ph; head.position.y = sin(ph * 2) * .004;
    for (const l of legs) { const a = l.e < 0 ? ph : ph + PI, py = .28 + cos(a) * .17, pz = sin(a) * .17, tilt = .3 - .28 * cos(a), hip = V(l.e * .085, 1, -.15), an = V(l.e * .105, py + .085 + .06 * tilt, pz - .09), d = an.clone().sub(hip), D = min(d.length(), .905), T = .455, S = .455, c = clamp((T * T + D * D - S * S) / (2 * T * D), -1, 1), u = d.normalize(), n = V(0, -u.z, u.y); if (n.z < 0) n.negate();
      const kn = hip.clone().addScaledVector(u, T * c).addScaledVector(n, T * Math.sqrt(1 - c * c)); place(l.th, hip, kn); place(l.sh, kn, an); l.so.position.copy(an).lerp(kn, .18); l.so.quaternion.copy(l.sh.quaternion); l.so.scale.y = .15; l.kn.position.copy(kn); l.ft.position.set(l.e * .105, py + .035, pz - .015); l.ft.rotation.x = tilt; }
    return p; } };
};
const me = makeRider('#f97316', '#e8ecef'), others = [['#1f6fd1', '#c8262b', 60, 28], ['#e8c51c', '#1b1d22', 95, 27.2], ['#2b9a6b', '#f0f0f0', 1400, 25], ['#d4417e', '#2453a6', 2900, 29]].map(([j, f, s, k], i) => ({ r: makeRider(j, f), s, v: k / 3.6, off: 1.5 + (i % 2) * .5 }));
scene.add(me.root, ...others.map(o => o.r.root));

// ---------- Light presets and quality ----------
const LIGHT = [
  { az: 2.5, el: .56, sun: '#fff0d8', si: 3.3, hs: '#bcd8f5', hg: '#6d7446', hi: 1.25, top: '#1f62b4', hor: '#b5d3e8', glow: '#ffe2b0', fog: .00021, cover: .5, ex: .82 },
  { az: 2.75, el: .16, sun: '#ff9a52', si: 3.6, hs: '#a9a5cf', hg: '#6a5444', hi: 1.05, top: '#2c4685', hor: '#f0ae7c', glow: '#ff9148', fog: .0003, cover: .46, ex: .86 },
  { az: 1.4, el: .3, sun: '#ffe9c9', si: 2.1, hs: '#d2dfe6', hg: '#78806a', hi: 1.6, top: '#7fa5bd', hor: '#dbe3e2', glow: '#fff0cf', fog: .0014, cover: .6, ex: .85 }];
const sunDir = V(0, 1, 0), pmrem = new THREE.PMREMGenerator(renderer);
const setLight = i => { const L = LIGHT[i]; sunDir.set(cos(L.az) * cos(L.el), sin(L.el), sin(L.az) * cos(L.el)); const u = skyMat.uniforms; u.sd.value.copy(sunDir); u.top.value.set(L.top); u.hor.value.set(L.hor); u.sunC.value.set(L.glow); u.cover.value = L.cover; sun.color.set(L.sun); sun.intensity = L.si; hemi.color.set(L.hs); hemi.groundColor.set(L.hg); hemi.intensity = L.hi; scene.fog.color.set(L.hor); scene.fog.density = L.fog; renderer.toneMappingExposure = L.ex; water.material.uniforms.sunDirection.value.copy(sunDir); water.material.uniforms.sunColor.value.set(L.glow);
  const es = new THREE.Scene(); es.add(new THREE.Mesh(sky.geometry, skyMat)); scene.environment?.dispose(); scene.environment = pmrem.fromScene(es, 0, .1, 10).texture; scene.environmentIntensity = .55; };
let quality = 2, ratio = 1, composer = null;
const resize = () => { const w = innerWidth, h = innerHeight; camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setPixelRatio(ratio); renderer.setSize(w, h, false); if (composer) { composer.setPixelRatio(ratio); composer.setSize(w, h); } $('res').textContent = `${Math.round(w * ratio)} × ${Math.round(h * ratio)}`; drawProfile(); };
const setQuality = q => { quality = q; ratio = min(devicePixelRatio, [.8, 1.25, 2][q]); const sm = [1024, 2048, 4096][q]; sun.shadow.mapSize.set(sm, sm); sun.shadow.map?.dispose(); sun.shadow.map = null; water.visible = q > 0; calm.visible = q === 0;
  composer?.dispose(); composer = null; if (q === 2) { composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 })); composer.addPass(new RenderPass(scene, camera)); composer.addPass(new UnrealBloomPass(new THREE.Vector2(256, 256), .16, .5, 1)); composer.addPass(new OutputPass()); } resize(); };

// ---------- Elevation profile ----------
const drawProfile = () => { const c = $('prof'), w = c.clientWidth, h = c.clientHeight, k = devicePixelRatio, x = c.getContext('2d'); if (!w) return; if (c.width !== Math.round(w * k)) { c.width = Math.round(w * k); c.height = Math.round(h * k); } x.setTransform(k, 0, 0, k, 0, 0); x.clearRect(0, 0, w, h); const Y = y => h - 3 - (y - 2) / 46 * (h - 8);
  for (let i = 0; i < w; i += 3) { const p = pts[min(LEN - 1, floor(i / w * LEN))], g = p.grade * 100; x.fillStyle = g > 4 ? '#ef4444' : g > 2 ? '#f59e0b' : g > -1 ? '#10b981' : '#3b82f6'; x.globalAlpha = i / w * LEN < st.s ? .95 : .5; x.fillRect(i, Y(p.y), 3, h); } x.globalAlpha = 1; const px = st.s / LEN * w; x.fillStyle = '#fff'; x.fillRect(px - 1, 0, 2, h); x.beginPath(); x.arc(px, max(6, Y(at(st.s).y)), 5, 0, 7); x.fill(); };

// ---------- Ride physics: power arrives once a second, motion is integrated every frame ----------
const st = { s: 20, v: 7, dist: 0, p: 210, sensor: 210, cad: 85, run: true, cam: 0 }, MASS = 86;
let tick = 0;
const step = dt => {
  tick += dt; if (tick >= 1) { tick %= 1; const t = +$('watt').value; st.sensor = t ? max(0, t + (rnd() - .5) * 12) : 0; }
  st.p += (st.sensor - st.p) * (1 - Math.exp(-dt * 2.2)); const g = at(st.s).grade, drive = st.p * .97 / max(st.v, 1.6), res = 9.81 * MASS * (g + .0045) + .5 * 1.2 * .34 * st.v * st.v;
  st.v = clamp(st.v + (drive - res) / MASS * dt, 0, 19); st.s = (st.s + st.v * dt) % LEN; st.dist += st.v * dt;
  const tc = st.p < 8 ? 0 : clamp(86 + st.p * .02 - g * 170, 58, 102); st.cad += (tc - st.cad) * (1 - Math.exp(-dt * 1.5));
};
const camP = V(0, 0, 0), look = V(0, 0, 0); let snap = true;
const updateCam = dt => {
  const p = at(st.s, 1.7), t = time.value; let P, L;
  if (st.cam === 0) { const b = at(st.s - 5.6, 1.15), f = at(st.s + 9, .9); P = V(b.x, max(b.y, p.y - .5) + 2.25, b.z); L = V(f.x, f.y + 1.05, f.z); }
  else if (st.cam === 1) { const b = at(st.s + 1.6, -2.6); P = V(b.x, b.y + 1.35, b.z); L = V(p.x, p.y + .95, p.z); }
  else if (st.cam === 2) { const b = at(st.s + .15, 1.7), f = at(st.s + 16, 1.3); P = V(b.x, b.y + 1.68, b.z); L = V(f.x, f.y + .9, f.z); }
  else { const b = at(st.s - 26, -9 + 7 * sin(t * .12)), f = at(st.s + 22, 0); P = V(b.x, max(p.y, ground(b.x, b.z)) + 13, b.z); L = V(f.x, f.y, f.z); }
  // vehicle-relative smoothing: only height is eased, so the bike never drifts in frame
  const k = snap ? 1 : 1 - Math.exp(-dt * 6); camP.set(P.x, lerp(camP.y, P.y, k), P.z); look.set(L.x, lerp(look.y, L.y, k), L.z); snap = false;
  camera.position.copy(camP); camera.lookAt(look); me.root.visible = st.cam !== 2;
  const fov = (st.cam === 1 ? 50 : 56) + st.v * .45 + (camera.aspect < 1 ? 14 : 0); if (abs(fov - camera.fov) > .05) { camera.fov = fov; camera.updateProjectionMatrix(); }
};
let lodT = 0;
const updateLod = () => { const c = camera.position, near = [70, 130, 200][quality], gr = [45, 95, 150][quality]; for (const k of chunks) { const n = c.distanceTo(k.c) - k.r < near; k.hi.visible = n; k.lo.visible = !n; } for (const g of grass) { const d = abs(((g.s - st.s) % LEN + LEN * 1.5) % LEN - LEN / 2); g.m.visible = d < gr; } };
const sx = V(0, 0, 0), sy = V(0, 0, 0), foc = V(0, 0, 0);
const updateSun = p => { // follow the rider in whole shadow texels, otherwise shadow edges shimmer
  foc.set(p.x + p.tx * 55, p.y, p.z + p.tz * 55); sx.crossVectors(UP, sunDir).normalize(); sy.crossVectors(sunDir, sx); const u = 190 / sun.shadow.mapSize.x, a = foc.dot(sx), b = foc.dot(sy); foc.addScaledVector(sx, Math.round(a / u) * u - a).addScaledVector(sy, Math.round(b / u) * u - b); sun.target.position.copy(foc); sun.position.copy(foc).addScaledVector(sunDir, 350); };
const frame = dt => {
  if (st.run) { time.value += dt; for (let r = dt; r > 0; r -= 1 / 120) step(min(r, 1 / 120)); }
  const d = st.run ? dt : 0, p = me.update(st.s, 1.7, st.v, st.cad, d); for (const o of others) { o.s = (o.s + o.v * (1 - clamp(at(o.s).grade * 7, -.4, .6)) * d) % LEN; o.r.update(o.s, o.off, o.v, 84, d); }
  updateCam(dt); updateSun(p); if ((lodT -= dt) <= 0) { lodT = .25; updateLod(); } water.material.uniforms.time.value = time.value * .55;
  if (composer) composer.render(); else renderer.render(scene, camera);
};
let last = 0, n = 0, acc = 0, worst = 0, hudT = 0, slow = 0, warm = 0;
const num = (v, d = 0) => v.toFixed(d).replace('.', ',').replace(/^-(0(,0)?)$/, '$1');
const loop = t => {
  const raw = (t - last) / 1000; last = t; const dt = min(raw, .1); frame(dt);
  if (raw < 1) { n++; acc += raw; worst = max(worst, raw); hudT += raw; }
  if (hudT > .25) { hudT = 0; $('w').textContent = num(st.p); $('v').textContent = num(st.v * 3.6, 1); $('g').textContent = num(at(st.s).grade * 100, 1); $('cad').textContent = num(st.cad); $('d').textContent = num(st.dist / 1000, 2); drawProfile(); }
  if (acc >= 2) { const f = n / acc; $('fps').textContent = Math.round(f); $('low').textContent = `längsta bild ${Math.round(worst * 1000)} ms`; n = acc = worst = 0; warm++;
    slow = f < 52 && warm > 2 ? slow + 1 : 0; if (slow >= 2 && ratio > .6 && !ride.lock) { ratio = max(.6, ratio * .85); slow = 0; resize(); } } // lower resolution when the computer cannot keep up
};
const ride = window.ride = { st, frame, renderer, others, setQuality, lock: false, snap: () => { snap = true; lodT = 0; } };

// ---------- Controls ----------
const save = () => { try { localStorage.robur3d = JSON.stringify({ watt: $('watt').value, cam: $('cam').value, light: $('light').value, q: $('q').value }); } catch {} };
const play = r => { st.run = r; $('play').textContent = r ? 'Pausa' : 'Starta'; };
const setWatt = w => { $('watt').value = w; $('wo').textContent = $('watt').value + ' W'; save(); };
const jump = s => { const ds = s - st.s; st.s = s; for (const o of others.slice(0, 2)) o.s = (o.s + ds + LEN) % LEN; ride.snap(); drawProfile(); };
$('watt').oninput = () => setWatt($('watt').value); $('play').onclick = () => play(!st.run);
$('cam').onchange = () => { st.cam = +$('cam').value; ride.snap(); save(); }; $('light').onchange = () => { setLight(+$('light').value); save(); }; $('q').onchange = () => { warm = 0; setQuality(+$('q').value); lodT = 0; save(); };
$('prof').onclick = e => { const r = $('prof').getBoundingClientRect(); jump(clamp((e.clientX - r.left) / r.width, 0, .999) * LEN); };
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())?.catch?.(() => {});
addEventListener('keydown', e => { if (/SELECT|BUTTON/.test(e.target.tagName) && e.code !== 'KeyH') return; if (e.code === 'Space') { e.preventDefault(); play(!st.run); } else if (e.code === 'ArrowUp' || e.code === 'ArrowDown') { e.preventDefault(); setWatt(+$('watt').value + (e.code === 'ArrowUp' ? 10 : -10)); } else if (e.code === 'KeyC') { $('cam').value = (st.cam + 1) % 4; $('cam').onchange(); } else if (e.code === 'KeyH') document.body.classList.toggle('clean'); });
addEventListener('resize', resize);
const start = async (d = {}) => {
  let o = {}; try { o = JSON.parse(localStorage.robur3d || '{}'); } catch {} for (const k of ['watt', 'cam', 'light', 'q']) if (o[k] != null) $(k).value = o[k];
  if (d?.s) Object.assign(st, { s: d.s, dist: d.dist }); setWatt($('watt').value); st.cam = +$('cam').value; setLight(+$('light').value); setQuality(+$('q').value); play(!matchMedia('(prefers-reduced-motion:reduce)').matches);
  frame(0); $('load').remove(); window.rideReady = true; last = performance.now(); renderer.setAnimationLoop(loop);
};
start();
