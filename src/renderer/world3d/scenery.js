/** Everything that is built: roads, bridges, signs, tunnel, villages, and the water. */
import { ROAD_HALF_WIDTH_M } from '../../core/nordmarken-ground.js';
import { HEIGHT_FACTOR, NODES, SECTIONS, sampleSection } from '../../core/nordmarken-route.js';
import * as THREE from './three.js';
import { roadTexture, signTexture, waterNormalTexture } from './textures.js';

const EDGE = 0.8;
const PIECE_POINTS = 128;

function geometryFrom(p, n, uv, idx) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  if (n) g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
  if (uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  if (!n) g.computeVertexNormals();
  return g;
}

function placed(mesh, x, y, z) {
  mesh.position.set(x, y, z);
  mesh.updateMatrix();
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/* ---------- Roads ---------- */

function addRoads(scene, shadows) {
  const pieces = [];
  const map = roadTexture();
  const material = new THREE.MeshStandardMaterial({ map, roughness: 0.93 });
  const across = [[-ROAD_HALF_WIDTH_M - EDGE, -0.22], [-ROAD_HALF_WIDTH_M, 0], [ROAD_HALF_WIDTH_M, 0], [ROAD_HALF_WIDTH_M + EDGE, -0.22]];
  for (const s of SECTIONS) {
    const n = Math.ceil(s.drawnM / 2);
    const pts = [];
    let drawn = 0;
    for (let i = 0; i <= n; i++) {
      const p = sampleSection(s, (i / n) * s.lengthM);
      if (i) drawn += Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z);
      pts.push({ ...p, drawn });
    }
    for (let from = 0; from < n; from += PIECE_POINTS) {
      const to = Math.min(n, from + PIECE_POINTS);
      const o = pts[from];
      const v0 = Math.floor(o.drawn / 12) * 12;
      const p = [];
      const nor = [];
      const uv = [];
      const idx = [];
      for (let i = from; i <= to; i++) {
        const q = pts[i];
        for (const [w, dy] of across) {
          p.push(q.x - q.tz * w - o.x, q.y + dy - o.y, q.z + q.tx * w - o.z);
          nor.push(0, 1, 0);
          uv.push(w / 8 + 0.5, (q.drawn - v0) / 12);
        }
        if (i < to) {
          const a = (i - from) * 4;
          for (let k = 0; k < 3; k++) idx.push(a + k, a + k + 1, a + k + 4, a + k + 1, a + k + 5, a + k + 4);
        }
      }
      const mesh = placed(new THREE.Mesh(geometryFrom(p, nor, uv, idx), material), o.x, o.y, o.z);
      mesh.receiveShadow = shadows;
      pieces.push(mesh);
      scene.add(mesh);
    }
  }
  // Plain asphalt where roads meet
  const plain = new THREE.MeshStandardMaterial({ color: '#4c4e52', roughness: 0.95 });
  for (const node of NODES) {
    const g = new THREE.CylinderGeometry(6.4, 6.8, 0.1, 28);
    const mesh = placed(new THREE.Mesh(g, plain), node.x, node.elevM * HEIGHT_FACTOR - 0.02, node.z);
    mesh.receiveShadow = shadows;
    scene.add(mesh);
  }
  return pieces;
}

/** Marker posts along the mountain roads. */
function addPosts(scene, ground) {
  const spots = [];
  for (const s of SECTIONS) {
    if (!['r5', 'r6', 'r7', 'r8'].includes(s.roadId)) continue;
    for (let d = 20; d < s.lengthM - 20; d += 40) {
      const p = sampleSection(s, d);
      for (const e of [-1, 1]) {
        const x = p.x - p.tz * e * 4.4;
        const z = p.z + p.tx * e * 4.4;
        if (ground.inTunnel(x, z, 3)) continue;
        spots.push([x, ground.height(x, z), z]);
      }
    }
  }
  const pole = new THREE.CylinderGeometry(0.045, 0.045, 1.3, 6);
  pole.translate(0, 0.5, 0);
  const mesh = new THREE.InstancedMesh(pole, new THREE.MeshLambertMaterial({ color: '#d9542b' }), spots.length);
  const m = new THREE.Matrix4();
  spots.forEach(([x, y, z], i) => mesh.setMatrixAt(i, m.makeTranslation(x, y, z)));
  mesh.frustumCulled = false;
  scene.add(mesh);
}

function addSign(scene, ground, p, side, map, { width = 1.5, height = 0.95, top = 2.5 } = {}) {
  const x = p.x - p.tz * side;
  const z = p.z + p.tx * side;
  const group = new THREE.Group();
  const steel = new THREE.MeshStandardMaterial({ color: '#8b9096', metalness: 0.6, roughness: 0.5 });
  for (const e of [-1, 1]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, top + 0.6, 8), steel);
    pole.position.set(e * width * 0.32, top / 2 - 0.3, -0.05);
    group.add(pole);
  }
  const board = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshStandardMaterial({ map, roughness: 0.6, side: THREE.DoubleSide })
  );
  board.position.y = top - height / 2;
  group.add(board);
  group.position.set(x, ground.height(x, z), z);
  group.rotation.y = Math.atan2(-p.tx, -p.tz); // Faces the rider
  scene.add(group);
}

function addSigns(scene, ground) {
  const climb = SECTIONS.find((s) => s.roadId === 'r7');
  for (const b of climb.bends) {
    const p = sampleSection(climb, Math.max(30, b.distM - 45));
    const elev = Math.round(sampleSection(climb, b.distM).elevM);
    addSign(scene, ground, p, 5.2, signTexture(String(b.number), `${elev} m ö.h.`, { back: '#7a3b1d' }));
  }
  // Finish arch at the summit
  const top = sampleSection(climb, climb.lengthM - 12);
  const red = new THREE.MeshStandardMaterial({ color: '#c62f2a', roughness: 0.6 });
  const arch = new THREE.Group();
  for (const e of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.7, 6.6, 0.7), red);
    leg.position.set(e * 4.9, 2.9, 0);
    leg.castShadow = true;
    arch.add(leg);
  }
  const map = signTexture('STORTOPPEN', '1 860 m', { back: '#c62f2a', w: 1024, h: 150 });
  const face = new THREE.MeshStandardMaterial({ map, roughness: 0.6 });
  const bar = new THREE.Mesh(new THREE.BoxGeometry(10.5, 1.55, 0.7), [red, red, red, red, face, face]);
  bar.position.y = 6.3;
  bar.castShadow = true;
  arch.add(bar);
  arch.position.set(top.x, top.y, top.z);
  arch.rotation.y = Math.atan2(-top.tx, -top.tz);
  scene.add(arch);
}

/* ---------- Bridges and the tunnel ---------- */

function addBridges(scene, ground, shadows) {
  const concrete = new THREE.MeshStandardMaterial({ color: '#8d8b85', roughness: 0.95 });
  const steel = new THREE.MeshStandardMaterial({ color: '#5d6468', roughness: 0.5, metalness: 0.6 });
  for (const b of ground.bridges) {
    const s = SECTIONS.find((q) => q.id === b.sectionId);
    const pace = s.drawnM / s.lengthM;
    // The deck follows the road in short pieces, also in a bend or on a slope
    const n = Math.max(2, Math.ceil(b.lengthM / 5));
    const parts = Array.from({ length: n }, (_, i) =>
      sampleSection(s, b.distM + (((i + 0.5) / n - 0.5) * b.lengthM) / pace)
    );
    const len = b.lengthM / n + 0.5;
    for (const p of parts) {
      const g = new THREE.Group();
      const add = (w, h, d, x, y, m) => {
        const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
        o.position.set(x, y, 0);
        o.castShadow = o.receiveShadow = shadows;
        g.add(o);
      };
      add(8.6, 0.75, len, 0, -0.66, concrete);
      for (const e of [-1, 1]) {
        add(0.35, 0.3, len, e * 4.15, -0.12, concrete);
        add(0.07, 0.07, len, e * 4.15, 1.0, steel);
        add(0.05, 0.05, len, e * 4.15, 0.55, steel);
        add(0.07, 1.1, 0.07, e * 4.15, 0.45, steel);
      }
      g.position.set(p.x, p.y, p.z);
      g.rotation.set(-Math.atan((p.gradePct / 100) * HEIGHT_FACTOR / pace), Math.atan2(p.tx, p.tz), 0, 'YXZ');
      scene.add(g);
    }
  }
}

function addTunnel(scene, ground, rock) {
  const { sectionId, fromM, toM } = ground.tunnel;
  const s = SECTIONS.find((q) => q.id === sectionId);
  const lining = new THREE.MeshStandardMaterial({
    color: '#6d6962',
    emissive: '#3a2f20', // Lamplight
    roughness: 1,
    side: THREE.DoubleSide,
    flatShading: true,
  });
  const rings = 36;
  const arc = 14;
  // The rock uses the terrain's own material, so that it blends with the hillside
  const addRock = (p, idx, material) => {
    const g = geometryFrom(p, null, null, idx);
    const c = new THREE.Color('#79756d');
    g.setAttribute('color', new THREE.Float32BufferAttribute(p.map((_, i) => [c.r, c.g, c.b][i % 3]), 3));
    const mesh = new THREE.Mesh(g, material);
    scene.add(mesh);
    return mesh;
  };
  const shell = (radius, lift, material, rough) => {
    const p = [];
    const idx = [];
    for (let i = 0; i <= rings; i++) {
      const q = sampleSection(s, fromM + ((toM - fromM) * i) / rings);
      for (let k = 0; k <= arc; k++) {
        const a = Math.PI * (k / arc);
        const bump = rough ? 1 + 0.16 * Math.sin(i * 2.3 + k * 1.7) * Math.sin(k * 2.9 - i) : 1;
        const w = Math.cos(a) * radius * bump;
        const h = Math.sin(a) * radius * lift * bump - 0.6;
        p.push(q.x - q.tz * w, q.y + h, q.z + q.tx * w);
        if (i < rings && k < arc) {
          const v = i * (arc + 1) + k;
          idx.push(v, v + 1, v + arc + 1, v + 1, v + arc + 2, v + arc + 1);
        }
      }
    }
    addRock(p, idx, material);
  };
  shell(5.4, 1.15, lining, false);
  shell(21, 0.95, rock, true);
  // Gravel floor from wall to wall
  const floor = [];
  const floorIdx = [];
  for (let i = 0; i <= rings; i++) {
    const q = sampleSection(s, fromM + ((toM - fromM) * i) / rings);
    for (const w of [-5.6, 5.6]) floor.push(q.x - q.tz * w, q.y - 0.12, q.z + q.tx * w);
    if (i) floorIdx.push(i * 2 - 2, i * 2 - 1, i * 2, i * 2 - 1, i * 2 + 1, i * 2);
  }
  scene.add(new THREE.Mesh(geometryFrom(floor, null, null, floorIdx), lining));
  // Portals: a rough rock wall around the opening, with a stone frame
  const frame = new THREE.MeshStandardMaterial({ color: '#8f8b82', roughness: 0.95 });
  for (const [d, dir] of [[fromM, 1], [toM, -1]]) {
    const q = sampleSection(s, d);
    const p = [];
    const idx = [];
    const steps = 7;
    const turns = arc * 2;
    for (let k = 0; k <= turns; k++) {
      const a = Math.PI * (k / turns);
      for (let j = 0; j <= steps; j++) {
        const f = j / steps;
        const r = 5.6 + 17 * f;
        const out = j ? Math.sin(k * 2.1 + j * 1.3) * Math.sin(j * 2.7 - k * 0.9) * 1.1 - f * 3.5 : 0.1;
        p.push(Math.cos(a) * r, Math.sin(a) * r * (1.15 - 0.18 * f) - 0.6, out);
        if (k < turns && j < steps) {
          const v = k * (steps + 1) + j;
          idx.push(v, v + 1, v + steps + 1, v + 1, v + steps + 2, v + steps + 1);
        }
      }
    }
    const group = new THREE.Group();
    const wall = addRock(p, idx, rock);
    group.add(wall);
    for (let k = 0; k < 15; k++) {
      const a = Math.PI * ((k + 0.5) / 15);
      const stone = new THREE.Mesh(new THREE.BoxGeometry(0.75, 1.28, 0.9), frame);
      stone.position.set(Math.cos(a) * 5.7, Math.sin(a) * 6.5 - 0.6, 0.2);
      stone.rotation.z = a;
      group.add(stone);
    }
    group.position.set(q.x, q.y, q.z);
    group.rotation.y = Math.atan2(-q.tx * dir, -q.tz * dir);
    scene.add(group);
  }
  const lamp = new THREE.MeshBasicMaterial({ color: '#ffe2a6' });
  for (let d = fromM + 8; d < toM; d += 14) {
    const q = sampleSection(s, d);
    const o = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.12, 1.4), lamp);
    o.position.set(q.x, q.y + 5.3, q.z);
    o.rotation.y = Math.atan2(q.tx, q.tz);
    scene.add(o);
  }
}

/* ---------- Villages ---------- */

/** Boxes and gable roofs with one colour per part, merged into a single mesh per village. */
class Parts {
  constructor() {
    this.list = [];
  }

  add(geo, colour, matrix) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.deleteAttribute('uv');
    g.applyMatrix4(matrix);
    const c = new THREE.Color(colour);
    const n = g.attributes.position.count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.list.push(g);
  }
}

function builder(parts, b, origin) {
  const base = new THREE.Matrix4()
    .makeRotationY(b.rotY)
    .setPosition(b.x - origin.x, b.y - origin.y, b.z - origin.z);
  const at = (x, y, z) => base.clone().multiply(new THREE.Matrix4().makeTranslation(x, y, z));
  return {
    box: (w, h, d, x, y, z, colour) => parts.add(new THREE.BoxGeometry(w, h, d), colour, at(x, y + h / 2, z)),
    tube: (r1, r0, h, x, y, z, colour, n = 14) =>
      parts.add(new THREE.CylinderGeometry(r1, r0, h, n), colour, at(x, y + h / 2, z)),
    /** Ridge along x, overhang included in w and d. */
    gable: (w, d, h, y, wallW, wallD, roof, wall, x = 0) => {
      const t = 0.22;
      const slope = Math.hypot(d / 2, h);
      const tilt = Math.atan2(h, d / 2);
      for (const e of [-1, 1]) {
        const m = at(x, y + h / 2 + 0.06, (e * d) / 4).multiply(new THREE.Matrix4().makeRotationX(e * tilt));
        parts.add(new THREE.BoxGeometry(w, t, slope + 0.15), roof, m);
      }
      const gh = h * (wallD / d);
      const g = new THREE.BufferGeometry();
      const v = [];
      for (const e of [-1, 1]) {
        const a = [(e * wallW) / 2, 0, (e * wallD) / 2];
        const c = [(e * wallW) / 2, 0, (-e * wallD) / 2];
        v.push(...a, ...c, (e * wallW) / 2, gh, 0);
      }
      g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
      g.computeVertexNormals();
      parts.add(g, wall, at(x, y, 0));
    },
  };
}

const GLASS = '#28343d';
const TRIM = '#e9e7df';

function windows(k, w, d, y, count, colour = TRIM) {
  for (let i = 0; i < count; i++) {
    const x = ((i + 0.5) / count - 0.5) * w * 0.88;
    for (const e of [-1, 1]) {
      k.box(1.15, 1.35, 0.1, x, y, (e * d) / 2, colour);
      k.box(0.92, 1.12, 0.14, x, y + 0.115, (e * d) / 2, GLASS);
    }
  }
}

const BUILD = {
  house(k, b) {
    const [w, d] = [b.width - 1, b.depth - 1];
    k.box(w + 0.2, b.foundationM + 0.35, d + 0.2, 0, -b.foundationM, 0, '#77756f');
    k.box(w, 3.9, d, 0, 0.3, 0, b.colour);
    for (const x of [-1, 1]) for (const z of [-1, 1]) k.box(0.22, 3.9, 0.22, (x * w) / 2, 0.3, (z * d) / 2, TRIM);
    windows(k, w, d, 1.5, 3);
    k.box(1.1, 2.2, 0.16, w * 0.02, 0.35, d / 2, '#3f4b3f');
    k.gable(w + 1, d + 1.1, 2.7, 4.15, w, d, '#4a3a35', b.colour);
    k.box(0.75, 1.9, 0.75, w * 0.22, 5.9, 0.5, '#8a4f3d');
  },
  barn(k, b) {
    const [w, d] = [b.width - 1.4, b.depth - 1];
    k.box(w + 0.2, b.foundationM + 0.4, d + 0.2, 0, -b.foundationM, 0, '#7c7a74');
    k.box(w, 4.6, d, 0, 0.3, 0, '#86291f');
    k.box(3.6, 3.7, 0.16, 0, 0.35, d / 2, '#6b2119');
    k.box(3.6, 0.18, 0.22, 0, 4.0, d / 2, TRIM);
    windows(k, w, d, 2, 4);
    k.gable(w + 0.9, d + 1.1, 3.9, 4.85, w, d, '#54575a', '#86291f');
  },
  church(k, b) {
    const [w, d] = [b.width - 5.5, b.depth - 1.5];
    k.box(b.width - 0.5, b.foundationM + 0.4, d + 0.3, 0, -b.foundationM, 0, '#8b8982');
    k.box(w, 6.2, d, 2.4, 0.3, 0, '#e6e3da');
    for (let i = 0; i < 4; i++) for (const e of [-1, 1]) k.box(0.95, 2.9, 0.14, -2.6 + i * 3.4, 1.9, (e * d) / 2, GLASS);
    k.gable(w + 0.6, d + 0.9, 4.3, 6.5, w, d, '#3b3f44', '#e6e3da', 2.4);
    k.box(5, 13, 5, -b.width / 2 + 3.2, 0.3, 0, '#e6e3da');
    k.box(1.5, 2.6, 0.2, -b.width / 2 + 3.2, 0.35, 2.5, '#4b3a2c');
    for (const e of [-1, 1]) k.box(1.3, 1.9, 0.16, -b.width / 2 + 3.2, 9.8, e * 2.5, GLASS);
    k.tube(0.05, 3.5, 9.5, -b.width / 2 + 3.2, 13.3, 0, '#3b3f44', 4);
  },
  lighthouse(k, b) {
    k.tube(3, 3.1, b.foundationM + 0.6, 0, -b.foundationM, 0, '#85837c');
    k.tube(1.75, 2.35, 8, 0, 0.6, 0, '#eceae3', 20);
    k.tube(1.55, 1.75, 3, 0, 8.6, 0, '#b8322a', 20);
    k.tube(1.35, 1.55, 3.6, 0, 11.6, 0, '#eceae3', 20);
    k.tube(2.1, 2.1, 0.25, 0, 15.2, 0, '#3a3d40', 20);
    k.tube(1.05, 1.05, 2, 0, 15.45, 0, '#f7e7a8', 12);
    k.tube(0.1, 1.45, 1.4, 0, 17.45, 0, '#b8322a', 16);
  },
  chalet(k, b) {
    const [w, d] = [b.width - 2, b.depth - 2];
    const h = 2.9 + (b.stories - 1) * 2.6;
    k.box(w + 0.2, b.foundationM + 1, d + 0.2, 0, -b.foundationM, 0, '#85807a');
    k.box(w, 2.9, d, 0, 0.6, 0, '#ddd6c6');
    k.box(w + 0.1, h - 0.6, d + 0.1, 0, 3.2, 0, '#75492b');
    windows(k, w, d, 1.5, 3, '#6b4329');
    for (let s = 0; s < b.stories; s++) windows(k, w, d, 3.9 + s * 2.5, 4, '#e2ddcf');
    for (const e of [-1, 1]) {
      k.box(w + 0.4, 0.14, 1.1, 0, 3.4, e * (d / 2 + 0.5), '#5e3a22');
      k.box(w + 0.4, 0.85, 0.09, 0, 3.55, e * (d / 2 + 1), '#6a4126');
    }
    k.gable(w + 1.9, d + 2.6, 2.6, 2.6 + h, w, d, b.stories > 1 ? '#4c5054' : '#7a4632', '#75492b');
    k.box(0.9, 1.9, 0.9, w * 0.25, 3.9 + h, 0.6, '#9a958c');
  },
  lodge(k, b) {
    const [w, d] = [b.width - 2, b.depth - 2];
    k.box(w + 0.2, b.foundationM + 1, d + 0.2, 0, -b.foundationM, 0, '#7d7973');
    k.box(w, 3.2, d, 0, 0.9, 0, '#a49d92');
    k.box(w + 0.1, 5.2, d + 0.1, 0, 4, 0, '#6d4428');
    for (const y of [1.8, 4.9, 7.3]) windows(k, w, d, y, 8, '#dcd6c8');
    k.gable(w + 1.8, d + 2.4, 4.6, 9.1, w, d, '#4a4e52', '#6d4428');
  },
  pylon(k, b) {
    k.box(1.8, b.foundationM + 0.3, 1.8, 0, -b.foundationM, 0, '#8b8982');
    k.tube(0.28, 0.4, 11, 0, 0.2, 0, '#8f959a', 10);
    k.box(5.4, 0.35, 0.35, 0, 10.7, 0, '#8f959a');
  },
};

function addBuildings(scene, ground, shadows) {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const villages = new Map();
  for (const b of ground.buildings()) villages.set(b.place, [...(villages.get(b.place) || []), b]);
  for (const list of villages.values()) {
    const parts = new Parts();
    for (const b of list) BUILD[b.kind](builder(parts, b, list[0]), b);
    const mesh = new THREE.Mesh(THREE.mergeGeometries(parts.list), material);
    mesh.castShadow = mesh.receiveShadow = shadows;
    scene.add(placed(mesh, list[0].x, list[0].y, list[0].z));
  }
  // Lift cable between the pylons
  const pylons = ground.buildings().filter((b) => b.kind === 'pylon');
  const pts = pylons.map((b) => new THREE.Vector3(b.x, b.y + 10.9, b.z));
  if (pts.length > 1) {
    const cable = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 40, 0.05, 5);
    scene.add(new THREE.Mesh(cable, new THREE.MeshLambertMaterial({ color: '#33373a' })));
  }
}

/* ---------- Water ---------- */

function addWater(scene, ground, span) {
  const normalMap = waterNormalTexture();
  const time = { value: 0 };
  const make = (colour) => {
    const m = new THREE.MeshStandardMaterial({ color: colour, roughness: 0.16, metalness: 0.05, normalMap, envMapIntensity: 1.1 });
    m.onBeforeCompile = (s) => {
      s.uniforms.time = time;
      s.vertexShader = `varying vec3 wp;\n${s.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nwp=(modelMatrix*vec4(position,1.)).xyz;'
      )}`;
      // Two sheets of ripples drifting over each other, calmer in the distance
      s.fragmentShader = `uniform float time;varying vec3 wp;\n${s.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `float far=1.-smoothstep(60.,1400.,length(wp-cameraPosition));
        vec3 ra=texture2D(normalMap,wp.xz/13.+time*vec2(.021,.013)).xyz*2.-1.;
        vec3 rb=texture2D(normalMap,wp.xz/37.-time*vec2(.009,.014)).xyz*2.-1.;
        vec2 r=(ra.xy+rb.xy)*(.1+.24*far);
        normal=normalize((viewMatrix*vec4(normalize(vec3(r.x,1.,r.y)),0.)).xyz);`
      )}`;
    };
    return m;
  };
  const sea = new THREE.PlaneGeometry(span, span);
  sea.rotateX(-Math.PI / 2);
  scene.add(placed(new THREE.Mesh(sea, make('#173d4d')), 0, 0, 0));

  const lakeMaterial = make('#1b434f');
  for (const lake of ground.lakes) {
    const g = new THREE.CylinderGeometry(1, 1, 0.01, 72, 1);
    g.scale(lake.rx * 1.14, 1, lake.rz * 1.14);
    scene.add(placed(new THREE.Mesh(g, lakeMaterial), lake.x, lake.levelM, lake.z));
  }

  const riverMaterial = make('#24494c');
  riverMaterial.side = THREE.DoubleSide;
  for (const river of ground.rivers) {
    const hw = river.width / 2 + 4;
    const p = [];
    const n = [];
    const uv = [];
    const idx = [];
    const o = river.points[0];
    river.points.forEach((q, i) => {
      const a = river.points[Math.max(0, i - 1)];
      const b = river.points[Math.min(river.points.length - 1, i + 1)];
      const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const tx = (b.x - a.x) / len;
      const tz = (b.z - a.z) / len;
      for (const e of [-1, 1]) {
        p.push(q.x - tz * e * hw - o.x, q.y - o.y, q.z + tx * e * hw - o.z);
        n.push(0, 1, 0);
        uv.push(e, i);
      }
      if (i) idx.push(i * 2 - 2, i * 2 - 1, i * 2, i * 2 - 1, i * 2 + 1, i * 2);
    });
    scene.add(placed(new THREE.Mesh(geometryFrom(p, n, uv, idx), riverMaterial), o.x, o.y, o.z));
  }
  return time;
}

export function addScenery(scene, ground, { shadows, span, rockMaterial }) {
  const roads = addRoads(scene, shadows);
  addPosts(scene, ground);
  addSigns(scene, ground);
  addBridges(scene, ground, shadows);
  addTunnel(scene, ground, rockMaterial);
  addBuildings(scene, ground, shadows);
  return {
    waterTime: addWater(scene, ground, span),
    /** Roads too far away to be seen are not drawn. */
    update(x, z) {
      for (const m of roads) m.visible = Math.hypot(m.position.x - x, m.position.z - z) < 3500;
    },
  };
}
