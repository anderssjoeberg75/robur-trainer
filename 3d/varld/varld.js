import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Water } from 'three/addons/objects/Water.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { loadHuman, makeCyclist } from './cyklist.js';
import { Tree } from '@dgreenheck/ez-tree';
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
const smoothTop = r => { const v = max(0, r - .18) ** 1.35 * 1.25; return v < .75 ? v : .75 + .5 * (1 - Math.exp(-(v - .75) / .5)); };
const base = (x, z) => {
  const [q, a] = qOf(x, z), shore = .69 + .19 * smooth(-.1, -.8, cos(a)) + .07 * noise(x / 170, z / 170);
  const land = 17 + 12 * cos(a) * smooth(.3, .9, q) + 13 * fbm(x / 210, z / 210);
  const wx = x + 120 * fbm(x / 420, z / 420 + 30, 3), wz = z + 120 * fbm(x / 420 + 50, z / 420, 3); let ridge = 0, am = .52, pr = 1, fx = wx / 900 + 4, fz = wz / 900 + 8; if (q > 1.05) for (let o = 0; o < 8; o++) { const nn = noise(fx, fz), sf = .05 / (1 + o * .8); let r = 1 + sf - Math.sqrt(nn * nn + sf * sf); r *= r; ridge += r * am * pr; pr = clamp(r * 1.5); am *= .5; fx = fx * 2.07 + 3.3; fz = fz * 2.07 + 1.7; }
  let h = lerp(-9, max(2.2, land), smooth(shore - .13, shore + .15, q));
  return h + smooth(1.12, 2.7, q) * (12 + 390 * smoothTop(ridge)) + smooth(1.3, 2, q) * 26 * fbm(x / 90, z / 90);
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


const U = new URLSearchParams(location.search), LI = +(U.get('light') || 0), CAM = U.get('cam') || 'back', S0 = +(U.get('s') || 60), RATIO = +(U.get('r') || 1);
const L = [
  { az: 2.35, el: .62, sun: '#ffeed6', si: 4.6, hs: '#a9c6ea', hg: '#5b5a3c', hi: 1.15, top: '#2a62ad', hor: '#b9cfe2', glow: '#ffeac8', fog: .00016, low: .0002, cover: .47, ex: .98 },
  { az: 2.95, el: .135, sun: '#ffa765', si: 5.6, hs: '#8fa0cc', hg: '#5a4a3c', hi: 1.2, top: '#33568f', hor: '#e2b28e', glow: '#ff9d55', fog: .0002, low: .0006, cover: .46, ex: 1.1 },
  { az: 1.15, el: .2, sun: '#ffdfb4', si: 4.2, hs: '#bccbd8', hg: '#5f6450', hi: 1.3, top: '#6d95b8', hor: '#d3d8d6', glow: '#ffe3b4', fog: .0004, low: .0075, cover: .52, ex: 1.0 }][LI];
const sunDir = V(cos(L.az) * cos(L.el), sin(L.el), sin(L.az) * cos(L.el)), glsl = v => `vec3(${v.map(x => x.toFixed(5)).join(',')})`, SD = glsl(sunDir.toArray()), GC = glsl(new THREE.Color(L.glow).toArray());
THREE.ShaderChunk.fog_pars_vertex = '#ifdef USE_FOG\nvarying vec3 vFV;\n#endif';
THREE.ShaderChunk.fog_vertex = '#ifdef USE_FOG\nvFV=mvPosition.xyz;\n#endif';
THREE.ShaderChunk.fog_pars_fragment = '#ifdef USE_FOG\nvarying vec3 vFV;uniform vec3 fogColor;uniform float fogDensity;\n#endif';
THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
{float fd=length(vFV);vec3 wd=normalize((vec4(vFV,0.)*viewMatrix).xyz);float wy=abs(wd.y)<1e-4?1e-4:wd.y;float b=1./22.;
float amt=fogDensity*fd+${L.low.toFixed(5)}*exp(-max(cameraPosition.y-8.,0.)*b)*(1.-exp(-clamp(fd*wy*b,-6.,60.)))/(wy*b);
vec3 ext=exp(-max(amt,0.)*vec3(.72,.95,1.3));vec3 fc=mix(fogColor,${GC},pow(max(dot(wd,${SD}),0.),6.)*.6);gl_FragColor.rgb=gl_FragColor.rgb*ext+fc*(1.-ext);}
#endif`;
{ const C = THREE.ShaderChunk.lights_fragment_begin, m = C.match(/directLight\.color \*= [^\n]*directionalShadowMap[^\n]*;/)[0]; THREE.ShaderChunk.lights_fragment_begin = C.replace(m, m + '\n#if UNROLLED_LOOP_INDEX == 0 && NUM_DIR_LIGHT_SHADOWS > 1\ndirectLight.color *= receiveShadow ? getShadow( directionalShadowMap[ 1 ], directionalLightShadows[ 1 ].shadowMapSize, directionalLightShadows[ 1 ].shadowIntensity, directionalLightShadows[ 1 ].shadowBias, directionalLightShadows[ 1 ].shadowRadius, vDirectionalShadowCoord[ 1 ] ) : 1.0;\n#endif'); }
const renderer = new THREE.WebGLRenderer({ canvas: $('c'), antialias: false });
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = L.ex * 1.12; renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, .15, 12000);
scene.fog = new THREE.FogExp2(L.hor, L.fog);
const sun = new THREE.DirectionalLight(L.sun, L.si), hemi = new THREE.HemisphereLight(L.hs, L.hg, L.hi); sun.castShadow = true;
const time = { value: 40 }, TL = new THREE.TextureLoader(), A = '/node_modules/@dgreenheck/ez-tree/src/';
const tex = async (u, srgb = true) => { const t = await TL.loadAsync(A + u); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 16; if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t; };
const [tGrass, tDirt, tLeafP, tLeafA, bP, bPn, bB, bBn] = await Promise.all([tex('app/public/grass.jpg'), tex('app/public/dirt_color.jpg'), tex('lib/assets/leaves/pine_color.png'), tex('lib/assets/leaves/aspen_color.png'), tex('lib/assets/bark/pine_color_1k.jpg'), tex('lib/assets/bark/pine_normal_1k.jpg', false), tex('lib/assets/bark/birch_color_1k.jpg'), tex('lib/assets/bark/birch_normal_1k.jpg', false)]);
// ---------- Sky ----------
const skyMat = new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { top: { value: new THREE.Color() }, hor: { value: new THREE.Color() }, sunC: { value: new THREE.Color() }, sd: { value: V(0, 1, 0) }, cover: { value: .5 }, time },
  vertexShader: `varying vec3 d;void main(){d=position;vec4 p=projectionMatrix*mat4(mat3(modelViewMatrix))*vec4(position,1.);gl_Position=p.xyww;}`,
  fragmentShader: `varying vec3 d;uniform vec3 top,hor,sunC,sd;uniform float cover,time;
  float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
  float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
  float f5(vec2 p){float s=0.,a=.5;for(int i=0;i<8;i++){s+=a*n(p);p=p*2.07+vec2(3.1,7.7);a*=.5;}return s;}
  void main(){vec3 r=normalize(d);float y=max(r.y,0.),m=max(dot(r,sd),0.);
  vec3 c=mix(hor,top,pow(smoothstep(0.,.75,y),.62));c+=sunC*(pow(m,6.)*.16+pow(m,60.)*.35+smoothstep(.99955,.9998,m)*14.);
  vec2 p=r.xz/(y+.13)*1.25+time*.004;p+=.35*vec2(f5(p*1.3+4.),f5(p*1.3+9.));float k=f5(p),l=f5(p+sd.xz*.13);
  float a=smoothstep(cover,cover+.3,k)*smoothstep(.02,.2,y);
  vec3 cl=mix(hor*.72+top*.12,vec3(1.)*.5+sunC*.75,clamp(.55+(k-l)*3.2,0.,1.));cl+=sunC*pow(m,10.)*.4;
  c=mix(c,cl,a*.9);gl_FragColor=vec4(c,1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  }` });
const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), skyMat); sky.frustumCulled = false; sky.renderOrder = -1; scene.add(sky);

{ const u = skyMat.uniforms; u.sd.value.copy(sunDir); u.top.value.set(L.top); u.hor.value.set(L.hor); u.sunC.value.set(L.glow); u.cover.value = L.cover; }
const pmrem = new THREE.PMREMGenerator(renderer); { const es = new THREE.Scene(); es.add(new THREE.Mesh(sky.geometry, skyMat)); scene.environment = pmrem.fromScene(es, 0, .1, 10).texture; scene.environmentIntensity = .45; }

const canvasTex = (w, h, draw, srgb = true) => { const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d', { willReadFrequently: true }), w, h); const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 16; if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t; };
const tn = (x, y, f, k = 0) => { const X = x * f, Y = y * f, i = floor(X), j = floor(Y), h = (a, b) => hash(((a % f) + f) % f + k * 991, ((b % f) + f) % f + k * 77); let u = X - i, v = Y - j; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v); return lerp(lerp(h(i, j), h(i + 1, j), u), lerp(h(i, j + 1), h(i + 1, j + 1), u), v); };
let bumpData;
const roadTex = canvasTex(1024, 2048, (x, w, h) => { // 6.8 m x 13.6 m of worn asphalt
  const cr = document.createElement('canvas'); cr.width = w; cr.height = h; const k = cr.getContext('2d', { willReadFrequently: true }); k.strokeStyle = '#fff'; k.lineCap = 'round';
  for (let n = 0; n < 9; n++) { let a = rnd() * w, b = rnd() * h, d = n < 5 ? PI / 2 + (rnd() - .5) * .4 : rnd() * 6.3; k.lineWidth = 1 + rnd() * 1.6; k.beginPath(); k.moveTo(a, b); for (let i = 0; i < 50 + rnd() * 60; i++) { d += (rnd() - .5) * .8; d = lerp(d, n < 5 ? PI / 2 : d, .1); a += cos(d) * 8; b += sin(d) * 8; k.lineTo(a, b); } k.stroke(); }
  const cd = k.getImageData(0, 0, w, h).data, im = x.createImageData(w, h), bd = new Uint8ClampedArray(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const u = i / w, v = j / h, q = (j * w + i) * 4, gr = hash(i, j), g2 = hash(i >> 1, (j >> 1) + 999);
    let g = 112 + (gr - .5) * 34 + (g2 - .5) * 30 + (tn(u, v, 6) - .5) * 20 + (tn(u, v, 34, 1) - .5) * 12; for (const c of [.17, .35, .65, .83]) g -= 9 * Math.exp(-(((u - c) / .045) ** 2)); if (g2 > .93) g += 32;
    let r = g * 1.01, G = g, b = g * .985, bump = 120 + (gr - .5) * 60 + (g2 - .5) * 90; const cc = cd[q + 3] / 255; r *= 1 - cc * .62; G *= 1 - cc * .62; b *= 1 - cc * .6; bump -= cc * 90;
    const wear = tn(u, v, 90, 3) * .6 + tn(u, v, 260, 4) * .5, dash = (v < .22) && abs(u - .5) < .0085, edge = (v * 6 % 1 < .5) && (abs(u - .055) < .0075 || abs(u - .945) < .0075);
    if ((dash || edge) && wear > .34 && cc < .5) { const m = clamp((wear - .34) * 5) * .86, t = 212 + (g2 - .5) * 26; r = lerp(r, t, m); G = lerp(G, t, m); b = lerp(b, t - 7, m); }
    im.data.set([r, G, b, 255], q); bd[j * w + i] = bump; }
  x.putImageData(im, 0, 0); bumpData = bd; });
const roadBump = canvasTex(1024, 2048, (x, w, h) => { const im = x.createImageData(w, h); for (let i = 0; i < w * h; i++) im.data.set([bumpData[i], bumpData[i], bumpData[i], 255], i * 4); x.putImageData(im, 0, 0); }, false);
{ const c = document.createElement('canvas'); c.width = c.height = 1024; const x = c.getContext('2d'); x.translate(0, 1024); x.scale(1, -1); { let sd = 5; const R = () => (sd = (sd * 16807) % 2147483647) / 2147483647; for (let i = 0; i < 24; i++) { const f = .06 + .9 * i / 24, w = 400 * Math.sin(PI * Math.min(1, f * .85 + .12)); x.save(); x.translate(512 + (R() * 2 - 1) * w, f * 960); x.rotate((R() - .5) * 2.4); x.globalAlpha = 1; x.filter = `brightness(${(.72 + R() * .6).toFixed(2)})`; const z = 95 + R() * 35; x.drawImage(tLeafA.image, -z, -z, 2 * z, 2 * z); x.restore(); } } const d = new Uint8Array(x.getImageData(0, 0, 1024, 1024).data);
  for (let i = 0; i < d.length; i += 4) { const l = d[i] * .3 + d[i + 1] * .6 + d[i + 2] * .1; if (d[i + 3] < 90) { d[i] = 88; d[i + 1] = 112; d[i + 2] = 38; } else if (d[i + 1] - d[i + 2] > 25) { d[i] = l * .62; d[i + 1] = l * .8; d[i + 2] = l * .26; } }
  const t = new THREE.DataTexture(d, 1024, 1024); t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 8; t.needsUpdate = true; globalThis.tLeafG = t; }
const tNeedle = (() => { const c = document.createElement('canvas'); c.width = c.height = 1024; const x = c.getContext('2d'); let sd = 7; const R = () => (sd = (sd * 16807) % 2147483647) / 2147483647; x.lineCap = 'round';
  const twig = (x0, y0, a, len, w) => { const n = floor(len / 6), br = .7 + R() * .65, bend = (R() - .5) * .5; let px = x0, py = y0; const P = []; for (let i = 0; i <= n; i++) { P.push([px, py, a + bend * i / n]); px += cos(a + bend * i / n) * len / n; py += sin(a + bend * i / n) * len / n; }
    x.strokeStyle = '#2c3a1c'; x.lineWidth = w * .75; x.beginPath(); P.forEach((p, i) => i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])); x.stroke();
    for (const [qx, qy, qa] of P) for (const e of [-1, 1]) for (let k = 0; k < 1; k++) { const an = qa + e * (.65 + R() * .5), l = w * (.75 + R() * .55), v = R(); x.strokeStyle = `rgb(${(58 + v * 48) * br | 0},${(84 + v * 58) * br | 0},${(36 + v * 28) * br | 0})`; x.lineWidth = 5; x.beginPath(); x.moveTo(qx, qy); x.lineTo(qx + cos(an) * l, qy + sin(an) * l); x.stroke(); } };
  for (let k = 0; k < 7; k++) { const f = k / 7, y = 960 - f * 780, l = (1 - f * .72) * 400; for (const e of [-1, 1]) twig(512, y, -PI / 2 + e * (1.05 - f * .35 + (R() - .5) * .2), l * (.7 + R() * .45), 30); }
  twig(512, 1010, -PI / 2, 940, 28);
  const f = document.createElement('canvas'); f.width = f.height = 1024; const y = f.getContext('2d'); y.translate(0, 1024); y.scale(1, -1); y.drawImage(c, 0, 0); const d = new Uint8Array(y.getImageData(0, 0, 1024, 1024).data); for (let i = 0; i < d.length; i += 4) if (d[i + 3] < 90) { d[i] = 58; d[i + 1] = 82; d[i + 2] = 34; }
  const t = new THREE.DataTexture(d, 1024, 1024); t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 8; t.needsUpdate = true; return t; })();
const SR = CAM === 'side' ? 84 : 160, swayed = (m, key) => { const o = m.onBeforeCompile; m.onBeforeCompile = (s, R) => { o.call(m, s, R); s.uniforms.uSw = time; s.fragmentShader = 'uniform float uSw;\n' + s.fragmentShader.replace('#include <lights_fragment_begin>', `vec4 swv=vec4(0.);
#if NUM_DIR_LIGHT_SHADOWS > 0
{vec2 sc=vDirectionalShadowCoord[0].xy*${SR.toFixed(1)};float gu=sin(uSw*1.25+sc.x*.12)*.6+sin(uSw*2.9+sc.y*.3)*.25;swv.xy=(vec2(.085,.05)*gu+.028*vec2(sin(uSw*5.+sc.y*2.3),sin(uSw*4.3+sc.x*2.7)))/${SR.toFixed(1)};}
#endif
` + THREE.ShaderChunk.lights_fragment_begin.replaceAll('vDirectionalShadowCoord[ i ]', '( vDirectionalShadowCoord[ i ] + swv )')); }; m.customProgramCacheKey = () => 'sw' + key; return m; };
// ---------- Terrain mesh, split in chunks so off-screen parts are skipped ----------
{
  const rkA = new Float32Array(G1 * G1), col = new Float32Array(G1 * G1 * 3), nor = new Float32Array(G1 * G1 * 3), c = new THREE.Color(), t = new THREE.Color();
  const C = s => new THREE.Color(s), gA = C('#5f7038'), gB = C('#7a8046'), dry = C('#998a56'), wood = C('#46452c'), rock = C('#77746f'), snow = C('#e8edf3'), sand = C('#b7a57f'), bed = C('#33443c');
  for (let j = 0; j < G1; j++) for (let i = 0; i < G1; i++) {
    const k = j * G1 + i, x = i * CELL - HALF, z = j * CELL - HALF, h = H[k];
    const dx = H[j * G1 + min(GN, i + 1)] - H[j * G1 + max(0, i - 1)], dz = H[min(GN, j + 1) * G1 + i] - H[max(0, j - 1) * G1 + i], l = hypot(dx, 2 * CELL, dz);
    nor.set([-dx / l, 2 * CELL / l, -dz / l], k * 3); const up = 2 * CELL / l;
    c.copy(gA).lerp(gB, clamp(.5 + noise(x / 38, z / 38) * .6)); c.lerp(dry, smooth(.1, .3, fbm(x / 190 + 40, z / 190, 2)) * .75 * smooth(12, 24, roadD[k]));
    c.lerp(wood, forest(x, z) * .85 * smooth(9, 22, roadD[k])); c.lerp(rock, smooth(.86, .7, up + noise(x / 25, z / 25) * .05)); c.lerp(rock, smooth(170, 260, h + 40 * noise(x / 60, z / 60)) * .8);
    c.lerp(snow, smooth(190, 285, h + 60 * fbm(x / 90, z / 90, 3)) * smooth(.62, .9, up)); c.lerp(sand, smooth(2.1, 1, h)); c.lerp(bed, smooth(.2, -2, h));
    rkA[k] = max(smooth(.84, .7, up + noise(x / 25, z / 25) * .05), smooth(150, 250, h + 40 * noise(x / 60, z / 60)) * .9, forest(x, z) * .55, smooth(2.4, 1.2, h)); col.set([c.r, c.g, c.b], k * 3);
  }
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .97, envMapIntensity: .6 }), S = 64;
  mat.onBeforeCompile = s => { Object.assign(s.uniforms, { tG: { value: tGrass }, tD: { value: tDirt } });
    s.vertexShader = 'attribute float rk;varying float vR;varying vec3 vW,vWN;\n' + s.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvR=rk;vW=position;vWN=normal;');
    s.fragmentShader = 'uniform sampler2D tG,tD;varying float vR;varying vec3 vW,vWN;float bh;\nvec3 tri(sampler2D t,vec3 p,vec3 n){vec3 w=pow(abs(n),vec3(4.));w/=w.x+w.y+w.z;return texture2D(t,p.zy).rgb*w.x+texture2D(t,p.xz).rgb*w.y+texture2D(t,p.xy).rgb*w.z;}\n' + s.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
    vec3 g=texture2D(tG,vW.xz/3.1).rgb/.052*.55+texture2D(tG,vW.zx/17.).rgb/.052*.45;g=mix(vec3(dot(g,vec3(.33))),g,.45);
    vec3 d=tri(tD,vW/5.,vWN)*.5+tri(tD,vW/31.,vWN)*.3+tri(tD,vW/140.,vWN)*.4;float dl=dot(d,vec3(.33))/.13;bh=mix(dot(g,vec3(.33))*.05,dl*.9,vR);
    diffuseColor.rgb*=mix(clamp(g,.25,2.2),vec3(clamp(dl,.3,2.)),vR);`).replace('#include <normal_fragment_maps>', `vec3 sX=dFdx(-vViewPosition),sY=dFdy(-vViewPosition),r1=cross(sY,normal),r2=cross(normal,sX);float dt=dot(sX,r1);vec3 gd=sign(dt)*(dFdx(bh)*r1+dFdy(bh)*r2);normal=normalize(max(abs(dt),1e-6)*normal-gd*mix(1.,min(1.5+length(vViewPosition)*.006,7.),vR));`); };
  swayed(mat, 'terrain');
  for (let cj = 0; cj < GN; cj += S) for (let ci = 0; ci < GN; ci += S) {
    const p = [], n = [], q = [], uv = [], rr = [], ix = [], w = S + 1;
    for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
      const k = (cj + j) * G1 + ci + i, x = (ci + i) * CELL - HALF, z = (cj + j) * CELL - HALF;
      p.push(x, H[k], z); n.push(nor[k * 3], nor[k * 3 + 1], nor[k * 3 + 2]); q.push(col[k * 3], col[k * 3 + 1], col[k * 3 + 2]); rr.push(rkA[k]);
      if (i < S && j < S) { const a = j * w + i; ix.push(a, a + w, a + 1, a + 1, a + w, a + w + 1); }
    }
    const g = new THREE.BufferGeometry(); for (const [nm, arr, s] of [['position', p, 3], ['normal', n, 3], ['color', q, 3], ['rk', rr, 1]]) g.setAttribute(nm, new THREE.Float32BufferAttribute(arr, s));
    g.setIndex(ix); const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m);
  }
  // pale mountain silhouettes beyond the terrain
  for (const [r, hh, f] of [[4300, 620, 3.1], [6200, 1050, 2.2]]) {
    const p = [], ix = [], n = 1400;
    for (let i = 0; i <= n; i++) { const a = i / n * 2 * PI, y = hh * (.42 + .75 * abs(fbm(cos(a) * f + r, sin(a) * f + 5, 8)) * 1.5); p.push(cos(a) * r, -60, sin(a) * r, cos(a) * r, y, sin(a) * r); if (i < n) { const k = i * 2; ix.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); } }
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
ribbon(4.1, -.05, swayed(new THREE.MeshStandardMaterial({ roughness: 1, map: tDirt, color: new THREE.Color(2.5, 2.35, 2.15), side: DS }), 'r1'), 3);
ribbon(3.4, 0, swayed(new THREE.MeshStandardMaterial({ map: roadTex, bumpMap: roadBump, bumpScale: 1.6, roughness: .82, envMapIntensity: .8, side: DS }), 'r2'), 250 / 18);

const paint = (g, fn) => { g = g.index ? g.toNonIndexed() : g; g.deleteAttribute('uv'); const p = g.attributes.position, a = [], c = new THREE.Color(); for (let i = 0; i < p.count; i++) { fn(c, p.getX(i), p.getY(i), p.getZ(i)); a.push(c.r, c.g, c.b); } g.setAttribute('color', new THREE.Float32BufferAttribute(a, 3)); return g; };
const flat = s => c => c.set(s);
const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), E = new THREE.Euler(), tint = new THREE.Color();
const houses = [];
for (const [s, side, d] of [[90, 1, 30], [330, -1, 34], [980, 1, 28], [1650, 1, 32], [2130, 1, 26], [2420, -1, 30], [2700, 1, 27], [3300, -1, 33], [3980, 1, 30], [4550, -1, 31]]) { const p = at(s, side * d); houses.push({ ...p, r: atan2(p.tx, p.tz) + PI / 2 + (rnd() - .5) * .5, k: rnd() }); }

// ---- realistic trees: generated branches with photo textures, distant ones become baked billboards ----
const noFlip = (m, back, wind = 0) => { m.onBeforeCompile = s => { if (wind) { s.uniforms.uT = time; s.vertexShader = 'uniform float uT;\n' + s.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
{vec2 wp=instanceMatrix[3].xz;float g=sin(uT*1.25+wp.x*.11+wp.y*.07)*.6+sin(uT*2.9+wp.x*.31)*.25+.45;float hh=${wind > .1 ? 'position.y*position.y*1.6' : 'position.y*position.y*.004'};transformed.x+=g*hh*${wind.toFixed(3)};transformed.z+=g*hh*${(wind * .6).toFixed(3)};${wind > .1 ? '' : 'transformed+=.022*vec3(sin(uT*5.+position.y*7.+wp.x),sin(uT*4.3+position.x*8.),sin(uT*5.7+position.z*7.));'}}`); } if (wind === .09) s.fragmentShader = s.fragmentShader.replace('#include <alphatest_fragment>', '{vec2 q=vMapUv*1024.;diffuseColor.a*=1.+.11*max(0.,.5*log2(max(dot(dFdx(q),dFdx(q)),dot(dFdy(q),dFdy(q)))));}\n#include <alphatest_fragment>'); s.fragmentShader = s.fragmentShader.replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal=normalize(vNormal);').replace('#include <opaque_fragment>', `{vec3 vd=normalize((vec4(-vViewPosition,0.)*viewMatrix).xyz);outgoingLight+=diffuseColor.rgb*${GC}*pow(max(dot(vd,${SD}),0.),3.)*${back.toFixed(2)};}\n#include <opaque_fragment>`); }; m.customProgramCacheKey = () => 'nf' + back + '_' + wind; return m; };
const makeTree = (preset, height, leaf, bark, barkN, tweak, form) => {
  const t = new Tree(); t.loadPreset(preset); tweak?.(t.options); t.generate();
  const b = t.branchesMesh.geometry.clone(), l = t.leavesMesh.geometry.clone(); b.computeBoundingBox(); l.computeBoundingBox(); const k = height / max(b.boundingBox.max.y, l.boundingBox.max.y); b.scale(k, k, k); l.scale(k, k, k); l.computeBoundingBox();
  const p = l.attributes.position, bb = l.boundingBox, H0 = bb.min.y, HH = bb.max.y - H0, bins = new Array(24).fill(.3), bi = y => min(23, floor((y - H0) / HH * 24)); for (let i = 0; i < p.count; i++) { const q = bi(p.getY(i)); bins[q] = max(bins[q], hypot(p.getX(i), p.getZ(i))); }
  if (form) { // natural outline: pointed spruce, rounded pine
    const fit = (x, y, z) => { const f = clamp((y - H0) / HH), a = f * 23, i0 = floor(a), wd = lerp(bins[i0], bins[min(23, i0 + 1)], a - i0); return form(f) / wd; };
    for (const [gg, lim] of [[l, 0], [b, .4]]) { const P = gg.attributes.position; for (let i = 0; i < P.count; i++) { const x = P.getX(i), y = P.getY(i), z = P.getZ(i), h = hypot(x, z); if (y < H0 || h < lim) continue; const k = fit(x, y, z); P.setXYZ(i, x * k, y + (form.tip || 0) * smooth(.8, 1, (y - H0) / HH) * (1 - min(1, h)), z * k); } }
    for (let i = 0; i < 24; i++) bins[i] = form((i + .5) / 24); height += (form.tip || 0) * .9; }
  const n = [], c = []; for (let i = 0; i < p.count; i++) { const x = p.getX(i), y = p.getY(i), z = p.getZ(i), f = (y - H0) / HH, r = hypot(x, z) / bins[bi(y)], v = V(x, 0, z).normalize().multiplyScalar(.75).add(V(0, .25 + f * .6, 0)).normalize(); n.push(v.x, v.y, v.z); const q = i >> 2, a = lerp(.3, 1, clamp(r * 1.1)) * lerp(.7, 1.05, f) * (.82 + .36 * hash(q, 5)); c.push(a, a, a * (.9 + .2 * hash(q, 9))); }
  l.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3)); l.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
  const lm = noFlip(new THREE.MeshLambertMaterial({ map: leaf, alphaTest: .5, side: DS, vertexColors: true }), .55, .09), bm = new THREE.MeshStandardMaterial({ map: bark, normalMap: barkN, roughness: .95 });
  // bake billboard
  const R = max(...bins) * 1.04, rt = new THREE.WebGLRenderTarget(512, 1024, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, samples: 4 }), bs = new THREE.Scene(); rt.texture.anisotropy = 8;
  bs.add(new THREE.Mesh(b, new THREE.MeshBasicMaterial({ map: bark, color: '#8a8a8a' })), new THREE.Mesh(l, new THREE.MeshBasicMaterial({ map: leaf, alphaTest: .45, side: DS, vertexColors: true })));
  const oc = new THREE.OrthographicCamera(-R, R, height * 1.02, 0, -50, 50), tm = renderer.toneMapping; renderer.toneMapping = 0; renderer.setRenderTarget(rt); renderer.setClearColor(leaf === tNeedle ? '#33421f' : '#5c7030', 0); renderer.clear(); renderer.render(bs, oc); renderer.setRenderTarget(null); renderer.toneMapping = tm;
  const g = mergeGeometries([0, PI / 2].map(a => { const q = new THREE.PlaneGeometry(2 * R, height * 1.02, 2, 2).translate(0, height * .51, 0), pp = q.attributes.position; for (let i = 0; i < pp.count; i++) { const v = V(pp.getX(i) / R * .7, .35 + .4 * pp.getY(i) / height, .15).normalize(); q.attributes.normal.setXYZ(i, v.x, v.y, v.z); } return q.rotateY(a); }));
  return { b, l, bm, lm, g, gm: noFlip(new THREE.MeshLambertMaterial({ map: rt.texture, alphaTest: .42, side: DS }), .3), near: [], far: [] };
};
const pineT = o => { o.branch.start[1] = .62; o.branch.children[0] = 46; o.branch.length[1] = 15; o.branch.angle[1] = 82; o.branch.gnarliness[1] = .22; o.leaves.size = 2.1; o.leaves.count = 26; };
const spr = sd => o => { o.seed = sd; o.branch.start[1] = .06; o.branch.children[0] = 120; o.branch.length[1] = 17; o.branch.angle[1] = 108; o.leaves.size = 2.1; o.leaves.count = 28; };
const bir = sd => o => { o.seed = sd; o.leaves.count = 30; o.branch.children[0] = 20; o.branch.start[1] = .34; o.leaves.size = 1.9; };
const cone = (R, tip) => Object.assign(f => R * (1 - f) ** .92 * (.9 + .16 * abs(sin(f * 21))) + .1, { tip }), dome = f => 1.1 + 1.7 * Math.sqrt(max(0, sin(PI * clamp(f * .85 + .12))));
const T = [[makeTree('Pine Medium', 17, tNeedle, bP, bPn, spr(11), cone(3.5, .7)), makeTree('Pine Medium', 14, tNeedle, bP, bPn, spr(977), cone(2.9, .6))], [makeTree('Aspen Medium', 13, tLeafG, bB, bBn, bir(18020)), makeTree('Aspen Medium', 11, tLeafG, bB, bBn, bir(4))], [makeTree('Pine Medium', 18, tNeedle, bP, bPn, pineT, dome)], [makeTree('Bush 1', 2.2, tLeafG, bP, bPn)]];
console.log('tris', T.flat().map(t => (t.b.index.count + t.l.index.count) / 3).join());
const inst = (geo, mat, list, cast = true) => { // split into 24 m cells so off-screen plants are skipped
  const cells = new Map(); for (const t of list) { const k = floor(t[0] / 24) + ',' + floor(t[2] / 24); cells.has(k) || cells.set(k, []); cells.get(k).push(t); }
  let last; const all = list.length > 60 ? [...cells.values()] : [list]; for (const L of all) { if (!L.length) continue; const m = new THREE.InstancedMesh(geo, mat, L.length); L.forEach((t, i) => { M.compose(V(t[0], t[1], t[2]), Q.setFromEuler(E.set(t[6] || 0, t[4], 0)), V(t[3], t[3] * (t[7] || 1), t[3])); m.setMatrixAt(i, M); m.setColorAt(i, t[5].isColor ? t[5] : tint.setScalar(t[5])); }); m.computeBoundingSphere(); m.boundingSphere.radius += 1; m.castShadow = cast; m.receiveShadow = true; scene.add(m); last = m; } return last; };
const instanced = inst;
const camAt = () => camera.position, fwd = V(0, 0, 0);
const RUN = +(U.get('run') || 40);
const populate = async () => {
  camera.updateMatrixWorld(); camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize(); const c = camera.position, STEP = 5.6, side = x => x;
  for (let gx = -1800; gx < 1800; gx += STEP) for (let gz = -1800; gz < 1800; gz += STEP) {
    const x = gx + rnd() * STEP, z = gz + rnd() * STEP, u = rnd(), kind = rnd(), sz = rnd(), ro = rnd(), d = toRoad(x, z); if (d < 7.5) continue; const f = forest(x, z), edge = f < .8 || d < 20, bush = edge && ro > .6 && u < .06 + f * .5; if (!bush && u > f * .88 + .008) continue;
    const y = ground(x, z); if (y < 1.5 || y > 175 + 40 * sz) continue; if (hypot(ground(x + 4, z) - y, ground(x, z + 4) - y) > 3.4 || houses.some(h => hypot(h.x - x, h.z - z) < 15)) continue;
    const dx = x - c.x, dz = z - c.z, D = hypot(dx, dz), ah = dx * fwd.x + dz * fwd.z; if (D < 5.5 || (ah < -70)) continue; if (ah > 0 && ah < D * .5 && D > 150) continue;
    const ty = bush ? 3 : kind < (edge ? .4 : .1) ? 1 : kind < (edge ? .55 : .35) ? 2 : 0, v = T[ty][floor(sz * 97) % T[ty].length], e = [x, y - .12, z, (.62 + sz * .62) * (d < 14 && ty !== 3 ? .75 : 1), ro * 6.28, .8 + ro * .35, 0, .9 + .25 * hash(floor(x), floor(z))];
    (min(D, hypot(x - at(S0 + RUN / 2).x, z - at(S0 + RUN / 2).z), hypot(x - at(S0 + RUN).x, z - at(S0 + RUN).z)) < (CAM === 'side' ? 72 : 50) ? v.near : v.far).push(e);
  }
  for (const v of T.flat()) { inst(v.b, v.bm, v.near); inst(v.l, v.lm, v.near); inst(v.g, v.gm, v.far, false); }
  // grass blades
  const blades = (n, h, w, spread) => { const p = [], cc = [], nn = [], lo = new THREE.Color('#2f3a19'), mi = new THREE.Color('#66763a'), hi = new THREE.Color('#a3a766'); for (let i = 0; i < n; i++) { const r = Math.sqrt(rnd()) * spread, t = rnd() * 6.28, q = rnd() * 6.28, x = cos(t) * r, z = sin(t) * r, hh = h * (.45 + rnd() * .75), l = hh * (.15 + rnd() * .5), X = cos(q) * w, Z = sin(q) * w, bx = sin(q) * l, bz = -cos(q) * l, m = [x + bx * .3, hh * .58, z + bz * .3], e = [x + bx, hh, z + bz];
    p.push(x - X, 0, z - Z, x + X, 0, z + Z, m[0] + X * .8, m[1], m[2] + Z * .8, x - X, 0, z - Z, m[0] + X * .8, m[1], m[2] + Z * .8, m[0] - X * .8, m[1], m[2] - Z * .8, m[0] - X * .8, m[1], m[2] - Z * .8, m[0] + X * .8, m[1], m[2] + Z * .8, ...e); cc.push(...lo, ...lo, ...mi, ...lo, ...mi, ...mi, ...mi, ...mi, ...hi); const N = V(bx * .5, 1, bz * .5).normalize(); for (let k = 0; k < 9; k++) nn.push(N.x, N.y, N.z); }
    const g = new THREE.BufferGeometry(); for (const [k, a] of [['position', p], ['normal', nn], ['color', cc]]) g.setAttribute(k, new THREE.Float32BufferAttribute(a, 3)); return g; };
  const gm = noFlip(new THREE.MeshLambertMaterial({ vertexColors: true, side: DS }), .5, .32), G = [blades(24, .52, .0055, .34), blades(11, .58, .015, .55)], gl = [[], []], fl = [[], [], []], ca = new THREE.Color('#ffffff'), cb = new THREE.Color('#d9c48a');
  for (let i = 0; i < 140000; i++) { const bs = rnd() * RUN, bp = at(S0 + bs), b0 = at(S0), D = 1 + 85 * rnd() ** 1.45, an = atan2(fwd.z, fwd.x) + (rnd() - .5) * 1.9, x = c.x + bp.x - b0.x + cos(an) * D, z = c.z + bp.z - b0.z + sin(an) * D, d = toRoad(x, z); let ex = 99; if (d < 9) { for (let s = floor(S0) - 20; s < S0 + 160; s++) { const p = pts[(s + LEN) % LEN], q = (x - p.x) * (x - p.x) + (z - p.z) * (z - p.z); if (q < ex * ex) ex = Math.sqrt(q); } if (ex < 3.75 + rnd() * .7) continue; }
    const y = ground(x, z); if (y < 1.1 || rnd() < forest(x, z) * .55 * smooth(8, 20, d)) continue; const pa = noise(x / 9, z / 9), col = ca.clone().lerp(cb, clamp(.35 + pa * .5 + .3 * noise(x / 1.7, z / 1.7))).multiplyScalar(.75 + rnd() * .4), low = smooth(3.6, 6.5, ex), far = D > 24 ? 1 : 0; gl[far].push([x, lerp(y + .24, y - .02, smooth(5, 11, d)) , z, (.45 + rnd() * .6) * (.55 + .5 * low) * (1 + .25 * pa) * (far ? 1.25 : 1), rnd() * 6.28, col]);
    if (D < 45 && ex > 4.6 && rnd() < .012 + .03 * max(0, noise(x / 6 + 40, z / 6))) fl[floor((noise(x / 25, z / 25) * .5 + .5) * 2.99)].push([x, y, z, .75 + rnd() * .5, rnd() * 6.28, 1]); }
  inst(G[0], gm, gl[0], false); inst(G[1], gm, gl[1], false);
  const loader = new GLTFLoader(), dr = new DRACOLoader(); dr.setDecoderPath('/node_modules/three/examples/jsm/libs/draco/gltf/'); loader.setDRACOLoader(dr);
  const load = async (n, size) => { const r = (await loader.loadAsync(A + 'app/public/' + n + '.glb')).scene; r.updateMatrixWorld(true); const bb = new THREE.Box3().setFromObject(r), k = size / max(bb.max.x - bb.min.x, bb.max.y - bb.min.y), o = []; r.traverse(m => { if (m.isMesh) { const g = m.geometry.clone().applyMatrix4(m.matrixWorld).scale(k, k, k); o.push([g, m.material]); } }); return o; };
  for (const [i, n] of ['flower_white', 'flower_yellow', 'flower_blue'].entries()) for (const [g, m] of await load(n, .3)) { m.side = DS; if (m.map) m.alphaTest = .4; m.transparent = false; m.depthWrite = true; m.roughness = .8; inst(g, m, fl[i], false); }
  const rk = [[], [], []]; for (let i = 0; i < 1500; i++) { const p = at(rnd() * LEN, (rnd() < .5 ? -1 : 1) * (7 + rnd() ** 1.5 * 60)), y = ground(p.x, p.z); if (y > -.5 && toRoad(p.x, p.z) > 6) rk[i % 3].push([p.x, y - .05, p.z, .3 + rnd() ** 4 * 2.6, rnd() * 6, .75 + rnd() * .3]); }
  for (const i of [0, 1, 2]) for (const [g, m] of await load('rock' + (i + 1), 1.2)) { m.envMapIntensity = .5; m.metalness = 0; inst(g, m, rk[i]); }
};
{ // reflector posts, power line
  const pg = mergeGeometries([paint(new THREE.BoxGeometry(.1, 1, .05).translate(0, .5, 0), flat('#d8d8d2')), paint(new THREE.BoxGeometry(.104, .18, .054).translate(0, .82, 0), flat('#1d1f22')), paint(new THREE.BoxGeometry(.05, .1, .062).translate(0, .82, 0), flat('#e2963c'))]), posts = [], poles = [], wire = [];
  for (let s = 0; s < LEN; s += 50) for (const e of [-4.3, 4.3]) { const p = at(s, e); posts.push([p.x, p.y - .3, p.z, 1.05, atan2(p.tx, p.tz), 1]); }
  inst(pg, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .6 }), posts);
  const tops = []; for (let s = 0; s < LEN; s += 50) { const p = at(s, -10.5), y = ground(p.x, p.z), yaw = atan2(p.tx, p.tz); poles.push([p.x, y - .3, p.z, 1, yaw, .8 + rnd() * .3]); tops.push([-.8, 0, .8].map(o => V(p.x + cos(yaw) * o, y + 7.95, p.z - sin(yaw) * o))); }
  const po = mergeGeometries([new THREE.CylinderGeometry(.09, .13, 8.2, 10).translate(0, 4.1, 0), new THREE.BoxGeometry(1.9, .1, .1).translate(0, 8, 0), ...[-.8, 0, .8].map(o => new THREE.CylinderGeometry(.035, .05, .18, 8).translate(o, 8.15, 0))].map(g => paint(g, flat('#5b5148')))); inst(po, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .9 }), poles);
  const wm = new THREE.MeshBasicMaterial({ color: '#17191c' }); tops.forEach((a, i) => { const b = tops[(i + 1) % tops.length]; a.forEach((p, k) => { const q = b[k], cv = new THREE.CatmullRomCurve3([0, .25, .5, .75, 1].map(t => p.clone().lerp(q, t).add(V(0, .3 - 3.2 * t * (1 - t), 0)))); scene.add(new THREE.Mesh(new THREE.TubeGeometry(cv, 14, .011, 4), wm)); }); });
}
{ // red cottages with white trim
  const box = (w, h, d, x, y, z, c) => paint(new THREE.BoxGeometry(w, h, d).translate(x, y, z), flat(c)), parts = [box(8, 3.2, 5.6, 0, 1.3, 0, '#6f251b'), box(8.3, 1.4, 5.9, 0, -.7, 0, '#77746e')];
  const gable = new THREE.BufferGeometry(); gable.setAttribute('position', new THREE.Float32BufferAttribute([4, 2.9, 2.8, 4, 2.9, -2.8, 4, 5.3, 0, -4, 2.9, -2.8, -4, 2.9, 2.8, -4, 5.3, 0], 3)); gable.setAttribute('uv', new THREE.Float32BufferAttribute(12, 2)); gable.computeVertexNormals(); parts.push(paint(gable, flat('#6f251b')));
  for (const e of [-1, 1]) { parts.push(paint(new THREE.BoxGeometry(9, .16, 4.1).rotateX(e * .7).translate(0, 4.17, e * 1.55), flat('#4a4745')));
    for (const x of [-4.02, 4.02]) parts.push(box(.2, 3.2, .2, x, 1.3, e * 2.82, '#d9d6cd'));
    for (const x of [-2.6, 2.6]) parts.push(box(1.3, 1.35, .1, x, 1.55, e * 2.82, '#d9d6cd'), box(1.02, 1.07, .12, x, 1.55, e * 2.83, '#2c3a47'), box(.07, 1.07, .14, x, 1.55, e * 2.83, '#d9d6cd')); parts.push(box(1.15, 2.2, .12, 0, .8, e * 2.82, '#d9d6cd'), box(.92, 2.05, .14, 0, .8, e * 2.83, '#35513f')); }
  parts.push(box(.8, 1.6, .8, 1.6, 5.4, .3, '#8a4a38'));
  const m = instanced(mergeGeometries(parts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .9 }), houses.map(h => [h.x, ground(h.x, h.z) + .5, h.z, .95 + h.k * .35, h.r, 1])); m.castShadow = true;
}

// ---------- Lake ----------
const wn = canvasTex(256, 256, (x, w, h) => {
  const im = x.createImageData(w, h), f = (a, b) => { let s = 0; for (const [p, q, k, o] of [[1, 2, 1, 0], [3, -1, .8, 1], [-4, 3, .6, 2], [5, 6, .4, 4], [-9, 4, .25, 3], [8, -11, .2, 5], [15, 9, .1, 1]]) s += k * sin((a * p + b * q) / w * 2 * PI + o + sin((a * q - b * p) / w * 2 * PI) * .8); return s; };
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const v = V((f(i - 1, j) - f(i + 1, j)) * .8, (f(i, j - 1) - f(i, j + 1)) * .8, 1).normalize(), k = (j * w + i) * 4; im.data.set([v.x * 127 + 128, v.y * 127 + 128, v.z * 127 + 128, 255], k); }
  x.putImageData(im, 0, 0); }, false);
const lakeG = new THREE.CircleGeometry(scale * 1.15, 64);
const water = new Water(lakeG, { textureWidth: 768, textureHeight: 768, waterNormals: wn, sunDirection: V(0, 1, 0), sunColor: 0xffffff, waterColor: 0x10262b, distortionScale: 1.6, fog: true });
water.rotation.x = -PI / 2; water.material.uniforms.size.value = 1.4; scene.add(water);
water.material.fragmentShader = water.material.fragmentShader.replace('normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) )', 'normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) * vec3(mix(1.,.25,smoothstep(20.,600.,length(eye-worldPosition.xyz))),1.,mix(1.,.25,smoothstep(20.,600.,length(eye-worldPosition.xyz)))) )');
{ const u = water.material.uniforms; u.sunDirection.value.copy(sunDir); u.sunColor.value.set(L.glow).multiplyScalar(.8); u.time.value = 7; }
const [hA, hB] = await Promise.all([loadHuman('/modeller/man.glb'), loadHuman('/modeller/kvinna.glb')]);
const me = makeCyclist(hA, { phase: CAM === 'side' ? .7 : 1.2 }), r2 = makeCyclist(hB, { main: '#1f4a7c', accent: '#d8dcdf', frame: '#7c1c20', helmet: '#20242b', phase: 2.6 }), r3 = makeCyclist(hA, { main: '#d3d6d4', light: '#1d5f58', accent: '#1d5f58', frame: '#c9ccce', helmet: '#1d5f58', phase: 4.4 });
scene.add(me.root, r2.root, r3.root);
const setupDone = 1;

const cy = CAM === 'pov' ? [[r2, 6.5, 1.75], [r3, 10.5, .95]] : [[me, 0, CAM === 'back' ? 1.35 : 1.6], [r2, CAM === 'side' ? -2.7 : 9, CAM === 'side' ? 2.3 : 1.8], [r3, CAM === 'side' ? -60 : 13.5, 1.1]];
me.root.visible = CAM !== 'pov'; for (const [r, d, o] of cy) r.place(at(S0 + d, o));
const SPD = 9.2, smoothAt = (s, o) => { const q = { x: 0, y: 0, z: 0 }; for (const d of [-4, -2, 0, 2, 4]) { const p = at(s + d, o); q.x += p.x / 5; q.y += p.y / 5; q.z += p.z / 5; } return q; };
const setCam = t => { const s = S0 + SPD * t, w = sin(t * .9), b = (d, o) => smoothAt(s + d, o); let P, K; if (CAM === 'back') { P = b(-4.1 - .25 * w, .5 + .12 * sin(t * .7)); P.y += 1.72 + .05 * w; K = b(9, .75); K.y += .95; } else if (CAM === 'side') { P = b(3.1 - .5 * t, -2.6); P.y += 1.12; K = b(-.7, 1.8); K.y += .92; } else if (CAM === 'high') { P = b(-15 + .6 * t, -5.5 + .35 * t); P.y += 5.6 + .22 * t; K = b(26, 1); K.y -= 1; } else { P = b(0, 1.6); P.y += 1.62; K = b(20, 1.1); K.y += 1; }
  camera.position.set(P.x, P.y, P.z); camera.fov = CAM === 'side' ? 40 : 50; camera.updateProjectionMatrix(); camera.lookAt(K.x, K.y, K.z); }; setCam(0);
await populate();
{ const sc = sun.shadow.camera, R = CAM === 'side' ? 42 : 80, p = at(S0 + RUN / 2 + (CAM === 'side' ? 0 : 45)); Object.assign(sc, { left: -R, right: R, top: R, bottom: -R, near: 5, far: 900 }); sun.shadow.mapSize.set(8192, 8192); sun.shadow.bias = -.0003; sun.shadow.normalBias = .05; sun.shadow.radius = 2; sun.target.position.set(p.x, p.y, p.z); sun.position.copy(sun.target.position).addScaledVector(sunDir, 420); scene.add(sun, sun.target, hemi); }
renderer.setPixelRatio(RATIO); renderer.setSize(innerWidth, innerHeight, false);
const comp = new EffectComposer(renderer, new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 })); comp.setPixelRatio(RATIO); comp.setSize(innerWidth, innerHeight);
comp.addPass(new RenderPass(scene, camera)); comp.addPass(new UnrealBloomPass(new THREE.Vector2(256, 256), .12, .6, .95)); comp.addPass(new OutputPass());
comp.addPass(new ShaderPass({ uniforms: { tDiffuse: { value: null } }, vertexShader: 'varying vec2 u;void main(){u=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}', fragmentShader: `varying vec2 u;uniform sampler2D tDiffuse;void main(){vec3 c=texture2D(tDiffuse,u).rgb;float l=dot(c,vec3(.3,.59,.11));c=mix(vec3(l),c,.92);vec2 q=u-.5;c*=1.-dot(q,q)*.42;c+=(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5)-.5)*.018;gl_FragColor=vec4(c,1.);}` }));
if (CAM !== 'high') water.visible = false;
const sun2 = new THREE.DirectionalLight('#000000', 1); sun2.castShadow = true; sun2.shadow.mapSize.set(2048, 2048); sun2.shadow.bias = -.0003; sun2.shadow.normalBias = .01; Object.assign(sun2.shadow.camera, { left: -13, right: 13, top: 13, bottom: -13, near: 5, far: 260 }); scene.add(sun2, sun2.target);
const cast = [], rc = []; scene.traverse(o => { if (o.isMesh && o.castShadow) cast.push(o); }); for (const [r] of cy) r.root.traverse(o => { if (o.isMesh && o.castShadow) rc.push(o); }); const rs = new Set(rc), stat = cast.filter(o => !rs.has(o)); let first = true;
// per rider: standing intervals [from, to] and head turns [from, to, angle]; seconds within the clip
const NIGHT = LI === 1, PLAN = CAM === 'side' ? [{ st: [[1.1, 3.1]], look: [[.25, 1, .45], [3.2, 4, -.3]] }, { st: [], look: [[1.3, 2.5, .5]] }, { st: [], look: [] }] : CAM === 'high' ? [{ st: [[1.2, 3.2]], look: [] }, { st: [], look: [[.6, 1.8, .6]] }, { st: [[.3, 2.2]], look: [] }] : NIGHT ? [{ st: [[1, 3]], look: [[3.2, 4, .5]] }, { st: [], look: [[.6, 1.7, .6]] }, { st: [[2, 4.5]], look: [] }] : [{ st: [], look: [[.5, 1.5, .55], [3, 3.9, -.45]] }, { st: [[.9, 3.1]], look: [] }, { st: [], look: [[2, 3.2, -.6]] }];
const pulse = (t, a, b, e) => smooth(a, a + e, t) * (1 - smooth(b - e, b, t)), stAt = (q, t) => q.pl.st.reduce((v, [a, b]) => max(v, pulse(t, a, b, .5)), 0);
const phAt = (q, t) => { let p = q.ph; const n = 60, d = t / n; for (let i = 0; i < n; i++) p += q.rpm * (1 - .22 * stAt(q, (i + .5) * d)) / 60 * 2 * PI * d; return p; };
const riders = cy.map(([r, d, o], i) => ({ r, d, o, ph: [1.2, 2.6, 4.4][i], rpm: [88, 93, 84][i], pl: PLAN[i] }));
window.step = t => { time.value = 40 + t; water.material.uniforms.time.value = 7 + t * .55; for (const [i, q] of riders.entries()) { const dr = .16 * sin(t * .55 + i * 2.1) - .16 * sin(i * 2.1), s = S0 + q.d + SPD * t + dr, a = phAt(q, t), st = stAt(q, t), o = q.o + .09 * sin(t * .8 + i * 2) + .02 * sin(t * 2.3 + i); q.r.place(at(s, o), SPD); q.r.lean.rotation.z += .012 * sin(t * 2.3 + i + 1.5); q.r.setPhase(a % (2 * PI), { st, look: q.pl.look.reduce((v, [f, e, k]) => v + k * pulse(t, f, e, .38), .05 * sin(t * .9 + i * 1.7)), nod: .025 * sin(t * 1.3 + i), sway: 1 + .25 * sin(t * .7 + i) }); q.r.roll((SPD * t + dr) / .34 % (2 * PI)); } setCam(t); { const p = at(S0 + SPD * t + (CAM === 'side' ? -1 : 5), 1.4); sun2.target.position.set(p.x, p.y, p.z); sun2.position.copy(sun2.target.position).addScaledVector(sunDir, 120); sun2.target.updateMatrixWorld(); }
  if (first) { first = false; rc.forEach(o => o.castShadow = false); renderer.render(scene, camera); sun.shadow.autoUpdate = false; stat.forEach(o => o.castShadow = false); rc.forEach(o => o.castShadow = true); } comp.render(); };
window.prof = () => { const T = f => { const x = performance.now(); for (let i = 0; i < 2; i++) { f(); renderer.getContext().readPixels(0, 0, 1, 1, 6408, 5121, new Uint8Array(4)); } return ((performance.now() - x) / 2 | 0); }; renderer.info.autoReset = false; renderer.info.reset(); step(.1); const o = { tri: renderer.info.render.triangles, calls: renderer.info.render.calls, all: T(() => step(.1)) }; renderer.shadowMap.autoUpdate = false; o.noShadow = T(() => step(.1)); o.direct = T(() => renderer.render(scene, camera)); renderer.shadowMap.autoUpdate = true; return o; };
window.grab = t => { step(t); return renderer.domElement.toDataURL('image/jpeg', .95).slice(23); };
step(0); document.getElementById('load')?.remove(); window.rideReady = true; console.log('done', JSON.stringify(renderer.info.memory));
