import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  ELEV_SCALE,
  NORDMARKEN_LAKES,
  NORDMARKEN_RIVERS,
  NORDMARKEN_ROUTES,
  WORLD_H,
  WORLD_W,
  elevToY,
  findClearBuildingPosition,
  mapToWorldXZ,
  sampleRoad3D,
  terrainHeightAt,
} from './nordmarken-data.js';

const $ = (id) => document.getElementById(id);

// ---------- Renderer & Scene ----------
const canvas = $('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.4, 3200);
camera.position.set(60, 225, 340);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.maxPolarAngle = Math.PI * 0.485;
controls.minDistance = 12;
controls.maxDistance = 950;
controls.target.set(85, 36, -15);
controls.update();

// ---------- Lighting Presets ----------
const sunLight = new THREE.DirectionalLight(0xfff5e0, 2.8);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(2048, 2048);
Object.assign(sunLight.shadow.camera, { left: -460, right: 460, top: 320, bottom: -320, near: 20, far: 1400 });
sunLight.shadow.bias = -0.0005;
scene.add(sunLight);

const hemiLight = new THREE.HemisphereLight(0x9bd0ff, 0x3b4d32, 0.95);
scene.add(hemiLight);

const LIGHT_MODES = {
  day: {
    sky: 0x7cb6e8,
    fog: 0xaad0ee,
    fogDensity: 0.00072,
    sunPos: [360, 420, 260],
    sunColor: 0xfff6e5,
    sunIntensity: 2.8,
    hemiSky: 0xa4d4ff,
    hemiGround: 0x3b5034,
    hemiIntensity: 1.0,
  },
  sunset: {
    sky: 0x2b3654,
    fog: 0xd98a5b,
    fogDensity: 0.00095,
    sunPos: [-420, 125, -180],
    sunColor: 0xffa654,
    sunIntensity: 3.1,
    hemiSky: 0xf4a261,
    hemiGround: 0x28293d,
    hemiIntensity: 0.85,
  },
  mist: {
    sky: 0x9eb7c7,
    fog: 0xc9dbe6,
    fogDensity: 0.00145,
    sunPos: [220, 240, 320],
    sunColor: 0xfff1dc,
    sunIntensity: 2.1,
    hemiSky: 0xdbeafe,
    hemiGround: 0x4b5c52,
    hemiIntensity: 1.15,
  },
};

function applyLightMode(modeKey) {
  const m = LIGHT_MODES[modeKey] || LIGHT_MODES.day;
  scene.background = new THREE.Color(m.sky);
  scene.fog = new THREE.FogExp2(m.fog, m.fogDensity);
  sunLight.position.set(...m.sunPos);
  sunLight.color.setHex(m.sunColor);
  sunLight.intensity = m.sunIntensity;
  hemiLight.color.setHex(m.hemiSky);
  hemiLight.groundColor.setHex(m.hemiGround);
  hemiLight.intensity = m.hemiIntensity;
}
applyLightMode('day');

// ---------- Pre-sample all 10 roads for roadbed blending & 3D ribbons ----------
const roadSamplesByRoute = new Map();
const allRoadPoints = [];
for (const r of NORDMARKEN_ROUTES) {
  const steps = Math.max(48, Math.round(r.km * 10));
  const arr = [];
  for (let i = 0; i <= steps; i++) {
    const d = (i / steps) * r.km;
    const sp = sampleRoad3D(r, d);
    arr.push(sp);
    allRoadPoints.push(sp);
  }
  roadSamplesByRoute.set(r.id, arr);
}

// ---------- Build 3D Nordic Terrain Mesh with Roadbed Blending ----------
const SEG_X = 250;
const SEG_Z = 150;
const PAD_W = WORLD_W + 140;
const PAD_H = WORLD_H + 140;

const terrainGeo = new THREE.PlaneGeometry(PAD_W, PAD_H, SEG_X, SEG_Z);
terrainGeo.rotateX(-Math.PI / 2);

const posAttr = terrainGeo.attributes.position;
const colors = new Float32Array(posAttr.count * 3);

// Spatial grid for fast roadbed blending
const CELL = 16;
const roadGrid = new Map();
for (const p of allRoadPoints) {
  const gx = Math.floor(p.x / CELL);
  const gz = Math.floor(p.z / CELL);
  const key = `${gx},${gz}`;
  let bucket = roadGrid.get(key);
  if (!bucket) {
    bucket = [];
    roadGrid.set(key, bucket);
  }
  bucket.push(p);
}

function nearestRoad(x, z) {
  const gx = Math.floor(x / CELL);
  const gz = Math.floor(z / CELL);
  let bestD2 = 99999;
  let bestY = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const bucket = roadGrid.get(`${gx + dx},${gz + dz}`);
      if (!bucket) continue;
      for (const p of bucket) {
        const d2 = (x - p.x) ** 2 + (z - p.z) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestY = p.y;
        }
      }
    }
  }
  return { dist: Math.sqrt(bestD2), y: bestY };
}

const cSand = new THREE.Color(0xc2b280);
const cMeadow = new THREE.Color(0x4f7d3a);
const cForest = new THREE.Color(0x284e2e);
const cTundra = new THREE.Color(0x7c7456);
const cRock = new THREE.Color(0x646b73);
const cSnow = new THREE.Color(0xf1f5f9);
const tmpCol = new THREE.Color();

const bakedHeights = new Float32Array(posAttr.count);

for (let i = 0; i < posAttr.count; i++) {
  const x = posAttr.getX(i);
  const z = posAttr.getZ(i);
  let h = terrainHeightAt(x, z);

  // Smoothly blend terrain to physically support every road & mountain switchback (keep bridges above fjord water!)
  const nr = nearestRoad(x, z);
  if (nr.dist < 22 && !(h < -1.5 && nr.y < 2.2)) {
    const t = Math.max(0, Math.min(1, (nr.dist - 4.2) / 17.8));
    const smoothT = t * t * (3 - 2 * t);
    h = (nr.y - 0.15) * (1 - smoothT) + h * smoothT;
  }

  posAttr.setY(i, h);
  bakedHeights[i] = h;

  const elevM = h / ELEV_SCALE;
  if (elevM < 12) {
    tmpCol.copy(cSand).lerp(cMeadow, Math.max(0, (elevM + 20) / 32));
  } else if (elevM < 320) {
    tmpCol.copy(cMeadow).lerp(cForest, (elevM - 12) / 308);
  } else if (elevM < 1150) {
    // Rich green Nordic mountain forest & sunny alpine slopes along Stortoppen
    tmpCol.copy(cForest).lerp(cMeadow, ((elevM - 320) / 830) * 0.55);
  } else if (elevM < 1520) {
    // High alpine pasture transitioning to sunlit mountain grass & rock
    tmpCol.copy(cMeadow).lerp(cTundra, (elevM - 1150) / 370);
  } else if (elevM < 1760) {
    // Rocky alpine ridge above tree line
    tmpCol.copy(cTundra).lerp(cRock, (elevM - 1520) / 240);
  } else {
    // Snow caps only on the highest peaks above 1 760 m
    const snowT = Math.min(1, (elevM - 1760) / 140);
    tmpCol.copy(cRock).lerp(cSnow, snowT);
  }
  colors[i * 3] = tmpCol.r;
  colors[i * 3 + 1] = tmpCol.g;
  colors[i * 3 + 2] = tmpCol.b;
}

terrainGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
terrainGeo.computeVertexNormals();

/** Exact bilinear height on the actual rendered terrain mesh at world (x, z). */
function sampleBakedTerrainY(x, z) {
  const u = Math.max(0, Math.min(SEG_X - 0.001, ((x + PAD_W * 0.5) / PAD_W) * SEG_X));
  const v = Math.max(0, Math.min(SEG_Z - 0.001, ((z + PAD_H * 0.5) / PAD_H) * SEG_Z));
  const ix = Math.floor(u);
  const iz = Math.floor(v);
  const fx = u - ix;
  const fz = v - iz;
  const stride = SEG_X + 1;
  const k = iz * stride + ix;
  const h00 = bakedHeights[k];
  const h10 = bakedHeights[k + 1];
  const h01 = bakedHeights[k + stride];
  const h11 = bakedHeights[k + stride + 1];
  const hx0 = h00 + (h10 - h00) * fx;
  const hx1 = h01 + (h11 - h01) * fx;
  return hx0 + (hx1 - hx0) * fz;
}

const terrainMesh = new THREE.Mesh(
  terrainGeo,
  new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.02,
  })
);
terrainMesh.receiveShadow = true;
scene.add(terrainMesh);

// ---------- Water (Fjord + Nordmarkssjön + Forest/Valley/Alpine Lakes + Flowing 3D Rivers) ----------
const waterGeo = new THREE.PlaneGeometry(PAD_W, PAD_H);
waterGeo.rotateX(-Math.PI / 2);
const waterMat = new THREE.MeshStandardMaterial({
  color: 0x0c4a6e,
  roughness: 0.18,
  metalness: 0.35,
  transparent: true,
  opacity: 0.88,
});
const waterMesh = new THREE.Mesh(waterGeo, waterMat);
waterMesh.position.y = 0.0;
waterMesh.receiveShadow = true;
scene.add(waterMesh);

// Helper to test if (x, z) falls inside one of the inland lakes (keeps trees/buildings out)
const lakeWorldSpecs = NORDMARKEN_LAKES.map((lk) => {
  const { x, z } = mapToWorldXZ(lk.mx, lk.my);
  const surfaceY = sampleBakedTerrainY(x, z) + 0.55;
  return { ...lk, x, z, surfaceY };
});

function isInsideInlandLake(x, z, pad = 2) {
  return lakeWorldSpecs.some((lk) => {
    const dx = (x - lk.x) / (lk.rx + pad);
    const dz = (z - lk.z) / (lk.rz + pad);
    return dx * dx + dz * dz < 1.0;
  });
}

// Render organic 3D inland lakes (Skogstjärnen, Dalsjön, Fjällsjön, Glaciärtjärnen)
for (const lk of lakeWorldSpecs) {
  const shape = new THREE.Shape();
  const segs = 28;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const wobble = 1 + 0.12 * Math.sin(3 * a + lk.mx) + 0.07 * Math.cos(5 * a);
    const px = Math.cos(a) * lk.rx * wobble;
    const py = Math.sin(a) * lk.rz * wobble;
    if (i === 0) shape.moveTo(px, py);
    else shape.lineTo(px, py);
  }
  const lakeGeo = new THREE.ShapeGeometry(shape);
  lakeGeo.rotateX(-Math.PI / 2);
  const lakeMesh = new THREE.Mesh(
    lakeGeo,
    new THREE.MeshStandardMaterial({
      color: lk.color,
      roughness: 0.16,
      metalness: 0.32,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
    })
  );
  lakeMesh.position.set(lk.x, lk.surfaceY, lk.z);
  scene.add(lakeMesh);
}

// Render smooth 3D flowing rivers & mountain streams hugging the baked terrain (below road bridges!)
function buildRiverRibbon(pts, width) {
  const worldPts = pts.map(([mx, my]) => mapToWorldXZ(mx, my));
  const curve = new THREE.CatmullRomCurve3(
    worldPts.map((p) => new THREE.Vector3(p.x, 0, p.z))
  );
  const steps = Math.max(36, pts.length * 10);
  const sampled = curve.getPoints(steps);
  const positions = new Float32Array((steps + 1) * 2 * 3);
  const indices = [];

  for (let i = 0; i <= steps; i++) {
    const p = sampled[i];
    const prev = sampled[Math.max(0, i - 1)];
    const next = sampled[Math.min(steps, i + 1)];
    const tx = next.x - prev.x;
    const tz = next.z - prev.z;
    const len = Math.hypot(tx, tz) || 1;
    const rx = -tz / len;
    const rz = tx / len;
    const hw = width * 0.5;
    const lx = p.x - rx * hw;
    const lz = p.z - rz * hw;
    const rxPos = p.x + rx * hw;
    const rzPos = p.z + rz * hw;
    // Stay gently visible on terrain, but dip cleanly underneath road ribbons where crossing!
    const nr = nearestRoad(p.x, p.z);
    let y = Math.max(0.15, sampleBakedTerrainY(p.x, p.z) + 0.35);
    if (nr.dist < 8.5) y = Math.min(y, nr.y + 0.12);

    positions[i * 6 + 0] = lx;
    positions[i * 6 + 1] = y;
    positions[i * 6 + 2] = lz;
    positions[i * 6 + 3] = rxPos;
    positions[i * 6 + 4] = y;
    positions[i * 6 + 5] = rzPos;
    if (i < steps) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

for (const rv of NORDMARKEN_RIVERS) {
  const mesh = new THREE.Mesh(
    buildRiverRibbon(rv.pts, rv.width),
    new THREE.MeshStandardMaterial({
      color: rv.color,
      roughness: 0.18,
      metalness: 0.3,
      transparent: true,
      opacity: 0.88,
      side: THREE.DoubleSide,
    })
  );
  scene.add(mesh);
}

// ---------- Build 3D Asphalt Road Ribbons for all 10 Roads ----------
const roadMeshes = new Map();

function buildRoadRibbon(samples, width = 6.4, yLift = 0.55) {
  const n = samples.length;
  const positions = new Float32Array(n * 2 * 3);
  const indices = [];
  for (let i = 0; i < n; i++) {
    const p = samples[i];
    const lenXZ = Math.hypot(p.tx, p.tz) || 1;
    const rx = -p.tz / lenXZ;
    const rz = p.tx / lenXZ;
    const hw = width * 0.5;
    const lx = p.x - rx * hw;
    const lz = p.z - rz * hw;
    const rxPos = p.x + rx * hw;
    const rzPos = p.z + rz * hw;
    const y = p.y + yLift;
    positions[i * 6 + 0] = lx;
    positions[i * 6 + 1] = y;
    positions[i * 6 + 2] = lz;
    positions[i * 6 + 3] = rxPos;
    positions[i * 6 + 4] = y;
    positions[i * 6 + 5] = rzPos;
    if (i < n - 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

for (const r of NORDMARKEN_ROUTES) {
  const samples = roadSamplesByRoute.get(r.id);
  const group = new THREE.Group();

  // Bright road shoulder / edge border so every road pops against forest & snow
  const border = new THREE.Mesh(
    buildRoadRibbon(samples, 6.8, 0.45),
    new THREE.MeshBasicMaterial({ color: 0xe2e8f0, side: THREE.DoubleSide })
  );
  group.add(border);

  // Asphalt surface
  const asphalt = new THREE.Mesh(
    buildRoadRibbon(samples, 5.6, 0.58),
    new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.8,
      metalness: 0.08,
      side: THREE.DoubleSide,
    })
  );
  asphalt.receiveShadow = true;
  group.add(asphalt);

  // Bold color-coded center stripe (green = flat/coast, amber = rolling/hills, red = mountain climbs)
  const highlight = new THREE.Mesh(
    buildRoadRibbon(samples, 2.0, 0.72),
    new THREE.MeshBasicMaterial({
      color: r.color,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
    })
  );
  group.add(highlight);

  scene.add(group);
  roadMeshes.set(r.id, { group, highlight });
}

// ---------- Instanced Nordic & Alpine Vegetation (Spruce + Broadleaf + Alpine Shrubs, 60 FPS!) ----------
const MAX_TREES = 3200;
const trunkGeo = new THREE.CylinderGeometry(0.25, 0.4, 2.2, 5);
trunkGeo.translate(0, 1.1, 0);
const crownGeo = new THREE.ConeGeometry(1.85, 6.2, 6);
crownGeo.translate(0, 4.6, 0);

const trunkInst = new THREE.InstancedMesh(
  trunkGeo,
  new THREE.MeshStandardMaterial({ color: 0x4a3525, roughness: 0.95 }),
  MAX_TREES
);
const crownInst = new THREE.InstancedMesh(
  crownGeo,
  new THREE.MeshStandardMaterial({ color: 0x1e4d2b, roughness: 0.9 }),
  MAX_TREES
);

// Deciduous / broadleaf Nordic birch & alpine trees (lower/mid Stortoppen)
const MAX_DECID = 900;
const decidCrownGeo = new THREE.DodecahedronGeometry(2.1, 0);
decidCrownGeo.translate(0, 4.0, 0);
const decidTrunkInst = new THREE.InstancedMesh(
  trunkGeo,
  new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.95 }),
  MAX_DECID
);
const decidCrownInst = new THREE.InstancedMesh(
  decidCrownGeo,
  new THREE.MeshStandardMaterial({ color: 0x3b7a37, roughness: 0.88 }),
  MAX_DECID
);

const dummy = new THREE.Object3D();
let treeCount = 0;
let decidCount = 0;
let rngState = 42;
const rand = () => {
  rngState = (rngState * 1664525 + 1013904223) >>> 0;
  return rngState / 4294967296;
};

// General world forest (up to 1 450 m alpine tree line!)
for (let attempt = 0; attempt < 13000 && treeCount < MAX_TREES - 550; attempt++) {
  const x = (rand() - 0.5) * (WORLD_W - 20);
  const z = (rand() - 0.5) * (WORLD_H - 20);
  const h = sampleBakedTerrainY(x, z);
  const elevM = h / ELEV_SCALE;
  if (elevM < 14 || elevM > 1450) continue;
  if (nearestRoad(x, z).dist < 7.8) continue;
  if (isInsideInlandLake(x, z, 3)) continue;

  const altScale = elevM > 1050 ? 0.55 + 0.45 * (1 - (elevM - 1050) / 450) : 1.0;
  const s = (0.68 + rand() * 0.72) * altScale;
  dummy.position.set(x, h - 0.35, z);
  dummy.rotation.y = rand() * Math.PI * 2;
  dummy.scale.set(s, s * (0.9 + rand() * 0.3), s);
  dummy.updateMatrix();
  if (elevM > 500 && elevM < 1280 && rand() < 0.32 && decidCount < MAX_DECID) {
    decidTrunkInst.setMatrixAt(decidCount, dummy.matrix);
    decidCrownInst.setMatrixAt(decidCount, dummy.matrix);
    decidCount++;
  } else {
    trunkInst.setMatrixAt(treeCount, dummy.matrix);
    crownInst.setMatrixAt(treeCount, dummy.matrix);
    treeCount++;
  }
}

// Dense Stortoppen mountainside vegetation right alongside the 21 switchbacks (740 m -> 1 620 m)
const alpeRef = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
for (let attempt = 0; attempt < 2600 && (treeCount < MAX_TREES || decidCount < MAX_DECID); attempt++) {
  const p = sampleRoad3D(alpeRef, rand() * alpeRef.km * 0.86);
  const angle = rand() * Math.PI * 2;
  const dist = 8.5 + rand() * 34;
  const x = p.x + Math.cos(angle) * dist;
  const z = p.z + Math.sin(angle) * dist;
  const h = sampleBakedTerrainY(x, z);
  const elevM = h / ELEV_SCALE;
  if (elevM < 650 || elevM > 1620) continue;
  if (nearestRoad(x, z).dist < 7.5) continue;
  if (isInsideInlandLake(x, z, 3)) continue;

  const altScale = elevM > 1300 ? 0.45 + 0.45 * (1 - (elevM - 1300) / 350) : 0.85;
  const s = (0.6 + rand() * 0.65) * altScale;
  dummy.position.set(x, h - 0.35, z);
  dummy.rotation.y = rand() * Math.PI * 2;
  dummy.scale.set(s, s * (0.85 + rand() * 0.3), s);
  dummy.updateMatrix();

  if (elevM < 1350 && rand() < 0.45 && decidCount < MAX_DECID) {
    decidTrunkInst.setMatrixAt(decidCount, dummy.matrix);
    decidCrownInst.setMatrixAt(decidCount, dummy.matrix);
    decidCount++;
  } else if (treeCount < MAX_TREES) {
    trunkInst.setMatrixAt(treeCount, dummy.matrix);
    crownInst.setMatrixAt(treeCount, dummy.matrix);
    treeCount++;
  }
}

trunkInst.count = treeCount;
crownInst.count = treeCount;
decidTrunkInst.count = decidCount;
decidCrownInst.count = decidCount;
scene.add(trunkInst, crownInst, decidTrunkInst, decidCrownInst);

// ---------- Landmarks: Nordic Villages, Farms, Lighthouse, Alpine Lodges & Summit Arch ----------
function groundYAt(mx, my, halfSpan = 2.6) {
  const raw = mapToWorldXZ(mx, my);
  const safe = findClearBuildingPosition(raw.x, raw.z, halfSpan, allRoadPoints, 6.8);
  if (!safe || isInsideInlandLake(safe.x, safe.z, halfSpan + 2)) return null;
  const { x, z } = safe;
  const y = Math.min(
    sampleBakedTerrainY(x, z),
    sampleBakedTerrainY(x - halfSpan, z - halfSpan),
    sampleBakedTerrainY(x + halfSpan, z - halfSpan),
    sampleBakedTerrainY(x - halfSpan, z + halfSpan),
    sampleBakedTerrainY(x + halfSpan, z + halfSpan)
  );
  return { x, y: y - 0.15, z };
}

const WALL_COLORS = [0x991b1b, 0xb91c1c, 0xd97706, 0xe2e8f0, 0x78350f, 0x64748b];
const ROOF_COLORS = [0x1e293b, 0x334155, 0x451a03];

function addNordicHouse(mx, my, { scale = 1, rotY = 0, wallColor = 0x991b1b, roofColor = 0x1e293b } = {}) {
  const pos = groundYAt(mx, my, 2.5 * scale);
  if (!pos || pos.y < 0.2) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  // Deep stone foundation skirt so buildings on steep slopes never float
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(5.15 * scale, 5.0 * scale, 4.15 * scale),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 })
  );
  base.position.y = -2.3 * scale;

  const walls = new THREE.Mesh(
    new THREE.BoxGeometry(5.0 * scale, 3.2 * scale, 4.0 * scale),
    new THREE.MeshStandardMaterial({ color: wallColor, roughness: 0.82 })
  );
  walls.position.y = 1.6 * scale;
  walls.castShadow = true;

  // Warm lit windows on front/back
  const winMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });
  const win1 = new THREE.Mesh(new THREE.BoxGeometry(0.9 * scale, 0.9 * scale, 4.08 * scale), winMat);
  win1.position.set(-1.2 * scale, 1.8 * scale, 0);
  const win2 = win1.clone();
  win2.position.x = 1.2 * scale;

  const roof = new THREE.Mesh(
    new THREE.ConeGeometry(4.1 * scale, 2.3 * scale, 4),
    new THREE.MeshStandardMaterial({ color: roofColor, roughness: 0.85 })
  );
  roof.rotation.y = Math.PI / 4;
  roof.position.y = 4.3 * scale;
  roof.castShadow = true;

  g.add(base, walls, win1, win2, roof);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

function addBarn(mx, my, rotY = 0.3) {
  const pos = groundYAt(mx, my, 4.5);
  if (!pos || pos.y < 0.3) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  const foundation = new THREE.Mesh(
    new THREE.BoxGeometry(9.6, 4.6, 5.4),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 })
  );
  foundation.position.y = -2.2;
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(9.5, 4.4, 5.2),
    new THREE.MeshStandardMaterial({ color: 0x991b1b, roughness: 0.85 })
  );
  body.position.y = 2.2;
  body.castShadow = true;
  const roof = new THREE.Mesh(
    new THREE.CylinderGeometry(0.2, 4.4, 9.8, 3),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.9 })
  );
  roof.rotation.z = Math.PI / 2;
  roof.position.y = 5.4;
  const silo = new THREE.Mesh(
    new THREE.CylinderGeometry(1.4, 1.4, 9.2, 10),
    new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.7 })
  );
  silo.position.set(5.8, 2.6, 0.5);
  g.add(foundation, body, roof, silo);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

function addChurch(mx, my, rotY = 0) {
  const pos = groundYAt(mx, my, 3.6);
  if (!pos || pos.y < 0.2) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  const whiteMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.75 });
  const darkRoof = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.85 });
  const foundation = new THREE.Mesh(
    new THREE.BoxGeometry(7.6, 5.2, 5.0),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 })
  );
  foundation.position.y = -2.4;
  const nave = new THREE.Mesh(new THREE.BoxGeometry(7.2, 4.8, 4.6), whiteMat);
  nave.position.y = 2.4;
  const tower = new THREE.Mesh(new THREE.BoxGeometry(3.0, 9.5, 3.0), whiteMat);
  tower.position.set(-2.4, 4.75, 0);
  const spire = new THREE.Mesh(new THREE.ConeGeometry(2.1, 5.8, 4), darkRoof);
  spire.rotation.y = Math.PI / 4;
  spire.position.set(-2.4, 12.2, 0);
  g.add(foundation, nave, tower, spire);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

function addLighthouse(mx, my) {
  const pos = groundYAt(mx, my, 2.0);
  if (!pos) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(2.1, 2.5, 4.5, 12),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 })
  );
  base.position.y = -2.0;
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(1.1, 2.0, 13, 12),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 })
  );
  body.position.y = 6.5;
  const band = new THREE.Mesh(
    new THREE.CylinderGeometry(1.38, 1.62, 3.0, 12),
    new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.6 })
  );
  band.position.y = 8.2;
  const lantern = new THREE.Mesh(
    new THREE.CylinderGeometry(1.1, 1.1, 1.8, 10),
    new THREE.MeshBasicMaterial({ color: 0xfef08a })
  );
  lantern.position.y = 13.8;
  const cap = new THREE.Mesh(
    new THREE.ConeGeometry(1.4, 1.6, 10),
    new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.5 })
  );
  cap.position.y = 15.4;
  g.add(base, body, band, lantern, cap);
  g.position.set(x, Math.max(0.2, y), z);
  scene.add(g);
}

function addAlpineLodge(mx, my, rotY = 0) {
  const pos = groundYAt(mx, my, 4.8);
  if (!pos) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(11.4, 7.5, 7.4),
    new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 })
  );
  base.position.y = -3.4;
  const timber = new THREE.Mesh(
    new THREE.BoxGeometry(10.8, 4.6, 6.8),
    new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.85 })
  );
  timber.position.y = 2.3;
  const roof = new THREE.Mesh(
    new THREE.ConeGeometry(8.8, 3.6, 4),
    new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.7 })
  );
  roof.rotation.y = Math.PI / 4;
  roof.position.y = 6.2;
  const win = new THREE.Mesh(
    new THREE.BoxGeometry(7.2, 1.2, 6.95),
    new THREE.MeshBasicMaterial({ color: 0xfde047 })
  );
  win.position.y = 2.4;
  g.add(base, timber, roof, win);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

// 1. Startbyn (Nordic hub village at Nordmarkssjön)
addChurch(206, 206, 0.2);
const startVillage = [
  [214, 202, 1.15, 0.1, 0], [224, 204, 0.95, -0.3, 2], [234, 199, 1.05, 0.4, 0],
  [218, 212, 0.9, 0.2, 3], [229, 211, 1.0, -0.2, 0], [240, 206, 0.85, 0.6, 1],
  [202, 197, 0.9, -0.4, 2], [195, 206, 0.95, 0.1, 0], [248, 198, 0.85, -0.5, 3],
  [258, 202, 0.9, 0.3, 0],
];
for (const [mx, my, s, r, ci] of startVillage) {
  addNordicHouse(mx, my, { scale: s, rotY: r, wallColor: WALL_COLORS[ci], roofColor: ROOF_COLORS[ci % 3] });
}

// 2. Hamnbyn & Västerhalvön (coastal village + Cape Nordmark lighthouse)
addLighthouse(52, 192);
const harbourVillage = [
  [120, 44, 1.0, 0.2, 0], [128, 48, 0.9, -0.3, 2], [110, 44, 0.85, 0.5, 3],
  [124, 58, 0.95, 0.1, 0], [108, 64, 0.85, -0.4, 1], [134, 42, 0.9, 0.3, 2],
  [76, 152, 0.85, 0.4, 0], [82, 164, 0.8, -0.2, 2], [96, 210, 0.9, 0.1, 0],
  [112, 214, 0.85, -0.3, 3],
];
for (const [mx, my, s, r, ci] of harbourVillage) {
  addNordicHouse(mx, my, { scale: s, rotY: r, wallColor: WALL_COLORS[ci], roofColor: ROOF_COLORS[ci % 3] });
}

// 3. Norra Viken (lakeside village)
const northVillage = [
  [294, 76, 1.0, 0.2, 0], [306, 75, 0.9, -0.2, 2], [316, 82, 0.85, 0.4, 3],
  [284, 78, 0.9, -0.5, 0], [322, 90, 0.85, 0.1, 1],
];
for (const [mx, my, s, r, ci] of northVillage) {
  addNordicHouse(mx, my, { scale: s, rotY: r, wallColor: WALL_COLORS[ci] });
}

// 4. Dalvägen & Södra Dalen (rural farms & red barns)
addBarn(292, 248, 0.25);
addNordicHouse(302, 252, { scale: 0.9, rotY: 0.2, wallColor: 0xd97706 });
addBarn(396, 252, -0.35);
addNordicHouse(406, 256, { scale: 0.95, rotY: -0.2, wallColor: 0x991b1b });
addBarn(498, 242, 0.4);
addNordicHouse(510, 244, { scale: 0.9, rotY: 0.1, wallColor: 0xe2e8f0 });
addBarn(448, 178, -0.15);
addNordicHouse(460, 174, { scale: 0.95, rotY: 0.3, wallColor: 0x991b1b });
addNordicHouse(482, 176, { scale: 0.85, rotY: -0.4, wallColor: 0xd97706 });

// 5. Skogsåsen & Vattenfallet
addNordicHouse(412, 46, { scale: 0.9, rotY: 0.4, wallColor: 0x78350f });
addNordicHouse(496, 76, { scale: 0.95, rotY: -0.2, wallColor: 0x991b1b });
addNordicHouse(552, 142, { scale: 0.9, rotY: 0.5, wallColor: 0x64748b });

// Authentic Savoyard / French Alpine Chalet (stone base, cream plaster/timber upper, wide overhanging slate/terracotta roof)
function addSavoyardChalet(mx, my, { scale = 1, rotY = 0, stories = 1, roofColor = 0x334155 } = {}) {
  const pos = groundYAt(mx, my, 3.4 * scale);
  if (!pos || pos.y < 0.2) return;
  const { x, y, z } = pos;
  const g = new THREE.Group();
  const hBody = (3.4 + (stories - 1) * 2.2) * scale;
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(6.8 * scale, 5.5 * scale, 5.2 * scale),
    new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.95 })
  );
  base.position.y = -2.5 * scale;
  const plaster = new THREE.Mesh(
    new THREE.BoxGeometry(6.4 * scale, hBody, 4.8 * scale),
    new THREE.MeshStandardMaterial({ color: stories > 1 ? 0xf5f0e6 : 0xe7dfd1, roughness: 0.85 })
  );
  plaster.position.y = hBody * 0.5;
  const timberBand = new THREE.Mesh(
    new THREE.BoxGeometry(6.6 * scale, 1.4 * scale, 5.0 * scale),
    new THREE.MeshStandardMaterial({ color: 0x7c4a26, roughness: 0.88 })
  );
  timberBand.position.y = hBody - 0.9 * scale;
  const win = new THREE.Mesh(
    new THREE.BoxGeometry(4.6 * scale, 0.95 * scale, 5.08 * scale),
    new THREE.MeshBasicMaterial({ color: 0xfef08a })
  );
  win.position.y = hBody - 0.9 * scale;
  const roof = new THREE.Mesh(
    new THREE.ConeGeometry(5.6 * scale, 2.6 * scale, 4),
    new THREE.MeshStandardMaterial({ color: roofColor, roughness: 0.82 })
  );
  roof.rotation.y = Math.PI / 4;
  roof.position.y = hBody + 1.2 * scale;
  g.add(base, plaster, timberBand, win, roof);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

function addSkiLiftPylon(mx, my) {
  const pos = groundYAt(mx, my, 1.6);
  if (!pos) return;
  const { x, y, z } = pos;
  const mat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.5, roughness: 0.4 });
  const g = new THREE.Group();
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.45, 11, 6), mat);
  pole.position.y = 5.0;
  const cross = new THREE.Mesh(new THREE.BoxGeometry(5.2, 0.45, 0.45), mat);
  cross.position.y = 10.2;
  g.add(pole, cross);
  g.position.set(x, y, z);
  scene.add(g);
}

// 6. Fjällkorset (Kurva 21 base town, 740 m)
const baseAlpeVillage = [
  [616, 136, 1.0, 0.2, 1, 0x9a3412], [612, 148, 1.1, -0.3, 2, 0x334155],
  [622, 156, 0.95, 0.4, 1, 0x9a3412], [636, 158, 0.95, -0.2, 1, 0x334155],
  [606, 138, 0.9, 0.5, 1, 0x9a3412], [608, 158, 1.0, 0.1, 1, 0x7c2d12],
];
for (const [mx, my, s, r, st, rc] of baseAlpeVillage) {
  addSavoyardChalet(mx, my, { scale: s, rotY: r, stories: st, roofColor: rc });
}

// 6b. Fjällgården (Kurva 16-15 hillside village, ~1 070 m)
addSavoyardChalet(706, 120, { scale: 0.9, rotY: 0.3, stories: 1, roofColor: 0x9a3412 });
addSavoyardChalet(714, 114, { scale: 0.85, rotY: -0.2, stories: 1, roofColor: 0x334155 });
addSavoyardChalet(698, 128, { scale: 0.85, rotY: 0.5, stories: 1, roofColor: 0x9a3412 });

// 7. Fjällbyn (Kurva 7-6 mountain village on Stortoppen, ~1 540 m — chapel + Nordic mountain lodges)
addChurch(704, 66, 0.25);
const huezVillage = [
  [712, 58, 0.95, 0.2, 2, 0x334155], [700, 74, 0.9, -0.3, 1, 0x9a3412],
  [718, 52, 0.9, 0.4, 1, 0x334155], [694, 62, 0.85, -0.4, 1, 0x9a3412],
  [726, 48, 0.9, 0.1, 2, 0x334155], [766, 62, 0.85, -0.2, 1, 0x9a3412],
];
for (const [mx, my, s, r, st, rc] of huezVillage) {
  addSavoyardChalet(mx, my, { scale: s, rotY: r, stories: st, roofColor: rc });
}

// 8. Fjällsjön Alpine Waffle Hut (on Kalfjällsvägen)
addAlpineLodge(604, 40, -0.25);

// 9. Stortoppen Fjällstation & Summit Village (Kurva 3 -> 1 & 1 860 m) + Ski-Lift Pylons
addAlpineLodge(772, 34, 0.35);
const resortChalets = [
  [764, 24, 1.05, -0.2, 2, 0x334155], [776, 42, 1.0, 0.4, 2, 0x451a03],
  [748, 26, 0.95, 0.15, 2, 0x334155], [780, 28, 1.1, -0.35, 2, 0x334155],
  [736, 30, 0.9, 0.25, 1, 0x9a3412], [772, 54, 0.95, -0.1, 2, 0x334155],
];
for (const [mx, my, s, r, st, rc] of resortChalets) {
  addSavoyardChalet(mx, my, { scale: s, rotY: r, stories: st, roofColor: rc });
}
addSkiLiftPylon(730, 80);
addSkiLiftPylon(746, 64);
addSkiLiftPylon(762, 48);

// Summit Finish Arch at Stortoppen 1 860 m
const alpeRoute = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
const summitPt = sampleRoad3D(alpeRoute, alpeRoute.km);
const arch = new THREE.Group();
const pillarMat = new THREE.MeshStandardMaterial({ color: 0xef4444, roughness: 0.4 });
const pL = new THREE.Mesh(new THREE.BoxGeometry(0.7, 7, 0.7), pillarMat);
pL.position.set(-3.2, 3.5, 0);
const pR = pL.clone();
pR.position.x = 3.2;
const bar = new THREE.Mesh(new THREE.BoxGeometry(7.6, 1.5, 0.8), pillarMat);
bar.position.y = 6.8;
arch.add(pL, pR, bar);
arch.position.set(summitPt.x, summitPt.y, summitPt.z);
arch.rotation.y = Math.atan2(summitPt.tx, summitPt.tz);
scene.add(arch);

// 21 Hairpin Markers along Stortoppen
const postMat = new THREE.MeshStandardMaterial({ color: 0xf97316, emissive: 0x7c2d12, roughness: 0.5 });
const postGeo = new THREE.BoxGeometry(0.8, 2.6, 0.8);
for (let i = 0; i < alpeRoute.pts.length - 1; i++) {
  const [mx, my, elev] = alpeRoute.pts[i];
  const { x, z } = mapToWorldXZ(mx, my);
  const post = new THREE.Mesh(postGeo, postMat);
  post.position.set(x, elevToY(elev) + 1.3, z);
  scene.add(post);
}

// ---------- Stylized 3D Cyclist ----------
const cyclist = new THREE.Group();
const bikeFrame = new THREE.Mesh(
  new THREE.BoxGeometry(0.45, 1.1, 2.3),
  new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.3, metalness: 0.5 })
);
bikeFrame.position.y = 1.0;
const riderBody = new THREE.Mesh(
  new THREE.CapsuleGeometry(0.45, 1.1, 4, 8),
  new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.6 })
);
riderBody.position.set(0, 2.15, -0.1);
riderBody.rotation.x = 0.45;
const helmet = new THREE.Mesh(
  new THREE.SphereGeometry(0.38, 10, 10),
  new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
);
helmet.position.set(0, 2.85, 0.35);
cyclist.add(bikeFrame, riderBody, helmet);
scene.add(cyclist);

// ---------- 2D Minimap in Corner ----------
const minimapSvg = $('minimapSvg');
let miniDot = null;
function initMinimap() {
  let html = '';
  for (const r of NORDMARKEN_ROUTES) {
    const d = r.pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0]},${p[1]}`).join(' ');
    html += `<path d="${d}" fill="none" stroke="${r.color}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity="0.72" />`;
  }
  html += `<circle id="miniDot" cx="0" cy="0" r="11" fill="#38bdf8" stroke="#ffffff" stroke-width="4" />`;
  minimapSvg.innerHTML = html;
  miniDot = document.getElementById('miniDot');
}
initMinimap();

// ---------- Interactive State & Controls ----------
let camMode = 'orbit'; // 'orbit' | 'ride'
let activeRoute = alpeRoute;
let distKm = 0;
let playing = true;
let watts = 240;

function estimateSpeedKmh(powerW, gradePct) {
  // Realistic road cycling speed (78 kg rider + 8 kg bike)
  const g = Math.max(-10, Math.min(16, gradePct)) / 100;
  if (g < -0.02) return Math.min(72, Math.max(28, 36 + Math.abs(g) * 320));
  const v = powerW / Math.max(22, 86 * 9.81 * (g + 0.005) + 12);
  return Math.max(7, Math.min(48, v * 3.6));
}

function setCamMode(mode) {
  camMode = mode;
  $('btnCamOrbit').classList.toggle('active', mode === 'orbit');
  $('btnCamRide').classList.toggle('active', mode === 'ride');
  $('btnCamAlpe').classList.remove('active');
  controls.enabled = mode === 'orbit';
  $('hint').style.display = mode === 'orbit' ? 'block' : 'none';
}

function highlightActiveRoute() {
  for (const [id, obj] of roadMeshes.entries()) {
    obj.highlight.material.opacity = id === activeRoute.id ? 1.0 : 0.45;
  }
}

$('btnCamOrbit').addEventListener('click', () => {
  setCamMode('orbit');
  camera.position.set(60, 225, 340);
  controls.target.set(85, 36, -15);
  controls.update();
});

$('btnCamRide').addEventListener('click', () => setCamMode('ride'));

$('btnCamAlpe').addEventListener('click', () => {
  setCamMode('orbit');
  $('btnCamOrbit').classList.remove('active');
  $('btnCamAlpe').classList.add('active');
  activeRoute = alpeRoute;
  $('selRoute').value = 'r7';
  highlightActiveRoute();
  const mid = sampleRoad3D(alpeRoute, 7.0);
  camera.position.set(mid.x - 95, mid.y + 72, mid.z + 135);
  controls.target.set(mid.x + 25, mid.y + 15, mid.z - 20);
  controls.update();
});

$('selRoute').addEventListener('change', (e) => {
  activeRoute = NORDMARKEN_ROUTES.find((r) => r.id === e.target.value) || alpeRoute;
  distKm = 0;
  $('rngPos').value = '0';
  highlightActiveRoute();
});

$('selLight').addEventListener('change', (e) => applyLightMode(e.target.value));

$('btnPlay').addEventListener('click', () => {
  playing = !playing;
  $('btnPlay').textContent = playing ? '⏸ Pausa cyklist' : '▶ Fortsätt';
});

$('rngPos').addEventListener('input', (e) => {
  distKm = (Number(e.target.value) / 1000) * activeRoute.km;
});

$('rngWatt').addEventListener('input', (e) => {
  watts = Number(e.target.value);
  $('lblWatt').textContent = `${watts} W`;
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

highlightActiveRoute();

// ---------- Animation Loop ----------
let lastTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;

  const pt = sampleRoad3D(activeRoute, distKm);
  const speedKmh = estimateSpeedKmh(watts, pt.gradePct);

  if (playing) {
    // 6x time-lapse in overview so you see the cyclist smoothly climb, 2x in ride cam
    const speedScale = camMode === 'orbit' ? 12 : 4;
    distKm += (speedKmh / 3600) * dt * speedScale;
    if (distKm >= activeRoute.km) distKm = 0;
    $('rngPos').value = String(Math.round((distKm / activeRoute.km) * 1000));
  }

  const roadSurfaceY = pt.y + 0.72;
  cyclist.position.set(pt.x, roadSurfaceY, pt.z);
  cyclist.rotation.y = Math.atan2(pt.tx, pt.tz);

  if (camMode === 'ride') {
    const camDist = 16;
    const desired = new THREE.Vector3(
      pt.x - pt.tx * camDist,
      roadSurfaceY + 5.8 - pt.ty * 3,
      pt.z - pt.tz * camDist
    );
    camera.position.lerp(desired, 0.12);
    camera.lookAt(pt.x + pt.tx * 24, roadSurfaceY + 2.8 + pt.ty * 10, pt.z + pt.tz * 24);
  } else {
    controls.update();
  }

  // Update HUD
  $('kElev').textContent = `${Math.round(pt.elevM)} m`;
  const sign = pt.gradePct >= 0 ? '+' : '';
  $('kGrade').textContent = `${sign}${pt.gradePct.toFixed(1).replace('.', ',')} %`;
  $('kDist').textContent = `${distKm.toFixed(1).replace('.', ',')} km`;
  $('kSpeed').textContent = `${Math.round(speedKmh)} km/h`;
  $('placeBadge').textContent = pt.label || activeRoute.name;

  if (miniDot) {
    miniDot.setAttribute('cx', (pt.x + 410).toFixed(1));
    miniDot.setAttribute('cy', (pt.z / 1.42 + 141).toFixed(1));
  }

  renderer.render(scene, camera);
}

requestAnimationFrame(animate);
