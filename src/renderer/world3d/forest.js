/** Forest and roadside grass: detailed trees near the rider, flat pictures of them further away. */
import { TREE_TILE_M } from '../../core/nordmarken-ground.js';
import { hash2, noise2 } from '../../core/nordmarken-data.js';
import { HEIGHT_FACTOR } from '../../core/nordmarken-route.js';
import * as THREE from './three.js';
import {
  birchBarkTexture,
  grassTexture,
  leafClusterTexture,
  randomFrom,
  spruceBranchTexture,
} from './textures.js';

const TREE_H = { spruce: 17, leaf: 12.5 };
const TREE_W = { spruce: 7.6, leaf: 9.6 };
const KINDS = ['spruce', 'leaf'];
const GRASS_TILE = 16;

/** Collects quads with free normals into one geometry. */
class Quads {
  constructor() {
    this.p = [];
    this.n = [];
    this.uv = [];
    this.i = [];
  }

  add(corners, normals, uvs = [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const b = this.p.length / 3;
    for (const c of corners) this.p.push(...c);
    for (const m of normals) this.n.push(...m);
    for (const t of uvs) this.uv.push(...t);
    this.i.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.i);
    return g;
  }
}

const unit = (x, y, z) => {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
};

function spruceCrown() {
  const q = new Quads();
  const rnd = randomFrom(77);
  const H = TREE_H.spruce;
  const tiers = 15;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = 1.3 + (H - 2) * f ** 0.94;
    const len = 3.7 * (1 - f) ** 0.82 + 0.35;
    const n = f > 0.85 ? 5 : 8;
    for (let k = 0; k < n; k++) {
      const a = ((k + rnd() * 0.5) / n) * Math.PI * 2 + t * 1.3;
      const l = len * (0.82 + rnd() * 0.36);
      const droop = l * (0.26 + 0.18 * (1 - f)) * (f > 0.9 ? -1 : 1);
      const half = Math.min(1.15, 0.24 * l + 0.28);
      const [c, s] = [Math.cos(a), Math.sin(a)];
      const at = (r, w, drop) => [c * r - s * w, y - drop, s * r + c * w];
      const nrm = unit(c, 0.75, s);
      // Two bent pieces, so the branch droops like a real one
      q.add(
        [at(0, -half, 0), at(l * 0.55, -half, droop * 0.35 + half * 0.3), at(l * 0.55, half, droop * 0.35 + half * 0.3), at(0, half, 0)],
        [nrm, nrm, nrm, nrm],
        [[0, 0], [0.55, 0], [0.55, 1], [0, 1]]
      );
      q.add(
        [at(l * 0.55, -half, droop * 0.35 + half * 0.3), at(l, -half, droop + half * 0.25), at(l, half, droop + half * 0.25), at(l * 0.55, half, droop * 0.35 + half * 0.3)],
        [nrm, nrm, nrm, nrm],
        [[0.55, 0], [1, 0], [1, 1], [0.55, 1]]
      );
    }
  }
  for (const a of [0, Math.PI / 2]) {
    const [c, s] = [Math.cos(a) * 0.5, Math.sin(a) * 0.5];
    const n = [unit(c, 1, s), unit(c, 1, s), unit(c, 1, s), unit(c, 1, s)];
    q.add([[-c, H - 1.6, -s], [-c, H + 0.7, -s], [c, H + 0.7, s], [c, H - 1.6, s]], n);
  }
  return q.geometry();
}

function leafCrown() {
  const q = new Quads();
  const rnd = randomFrom(5);
  for (let i = 0; i < 74; i++) {
    const v = rnd();
    const a = rnd() * Math.PI * 2;
    const y = 3.6 + v * 8;
    const wide = 3.5 * Math.sin(Math.PI * (0.16 + 0.8 * v)) ** 0.8;
    const r = wide * Math.sqrt(0.25 + 0.75 * rnd());
    const c = [Math.cos(a) * r, y, Math.sin(a) * r];
    const size = 0.95 + rnd() * 0.75;
    const n = unit(c[0], (y - 6.5) * 0.7 + 1.6, c[2]);
    const yaw = rnd() * Math.PI * 2;
    const tip = (rnd() - 0.5) * 1.3;
    const u = [Math.cos(yaw) * size, 0, Math.sin(yaw) * size];
    const w = [-Math.sin(yaw) * Math.sin(tip) * size, Math.cos(tip) * size, Math.cos(yaw) * Math.sin(tip) * size];
    const at = (e, f) => [0, 1, 2].map((k) => c[k] + e * u[k] + f * w[k]);
    q.add([at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)], [n, n, n, n]);
  }
  return q.geometry();
}

/** Leaves, needles and grass are lit alike from both sides. */
function bothSidesLit(s) {
  s.fragmentShader = s.fragmentShader.replace(
    '#include <normal_fragment_begin>',
    'vec3 normal=normalize(vNormal);vec3 nonPerturbedNormal=normal;'
  );
}

function sway(material, strength, time) {
  material.onBeforeCompile = (s) => {
    s.uniforms.time = time;
    s.vertexShader = `uniform float time;\n${s.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      #ifdef USE_INSTANCING
      vec2 at=instanceMatrix[3].xz;
      #else
      vec2 at=vec2(0.);
      #endif
      float lift=max(position.y,0.);
      transformed.xz+=${strength.toFixed(4)}*lift*vec2(sin(time*1.3+at.x*.12+position.y*.3),cos(time*1.1+at.y*.1+position.x*.7));`
    )}`;
    bothSidesLit(s);
  };
}

export class Forest {
  constructor(ground, scene, quality, shadows) {
    this.ground = ground;
    this.scene = scene;
    this.near = quality.treeNear;
    this.far = quality.treeFar;
    this.grassRadius = quality.grassRadius;
    this.time = { value: 0 };
    this.tiles = new Map();
    this.grassTiles = new Map();
    this.last = { x: Infinity, z: Infinity };
    this.lastGrass = { x: Infinity, z: Infinity };
    this.pending = [];
    this.pendingGrass = [];

    const cards = (map) => {
      const m = new THREE.MeshLambertMaterial({ map, alphaTest: 0.42, side: THREE.DoubleSide });
      sway(m, 0.006, this.time);
      return m;
    };
    const trunk = (bottom, top, h, material) => {
      const g = new THREE.CylinderGeometry(top, bottom, h, 7);
      g.translate(0, h / 2 - 0.4, 0);
      return [g, material];
    };
    const bark = new THREE.MeshLambertMaterial({ color: '#54443a' });
    const birch = new THREE.MeshLambertMaterial({ map: birchBarkTexture() });
    this.parts = {
      spruce: [trunk(0.27, 0.05, TREE_H.spruce - 1, bark), [spruceCrown(), cards(spruceBranchTexture())]],
      leaf: [trunk(0.17, 0.06, 9.5, birch), [leafCrown(), cards(leafClusterTexture())]],
    };
    // Room for the densest forest: one tree per ~140 m²
    const capacity = Math.ceil((Math.PI * (this.near + 20) ** 2) / 120);
    this.meshes = {};
    for (const kind of KINDS) {
      this.meshes[kind] = this.parts[kind].map(([geo, mat], part) => {
        const m = new THREE.InstancedMesh(geo, mat, capacity);
        m.count = 0;
        m.castShadow = shadows;
        m.receiveShadow = shadows && part === 1;
        m.frustumCulled = false;
        m.setColorAt(0, new THREE.Color('white'));
        scene.add(m);
        return m;
      });
    }
    this.capacity = capacity;
    if (this.grassRadius) this._createGrass(shadows);
  }

  /** Photographs one tree of each kind for the distance. Call once, with the final renderer. */
  bakeDistantTrees(renderer) {
    const target = new THREE.WebGLRenderTarget(512, 512, {
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      colorSpace: THREE.SRGBColorSpace,
    });
    const scene = new THREE.Scene();
    scene.add(new THREE.AmbientLight('#ffffff', 2.1));
    const top = new THREE.DirectionalLight('#ffffff', 1.6);
    top.position.set(0.3, 1, 0.7);
    scene.add(top);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, 0, 0.1, 100);
    camera.position.set(0, 0, 50);
    const tone = renderer.toneMapping;
    const size = target.width / 2;
    renderer.toneMapping = 0;
    renderer.setRenderTarget(target);
    renderer.setClearColor('#3c5029', 0);
    renderer.clear();
    KINDS.forEach((kind, i) => {
      const group = new THREE.Group();
      for (const [geo, mat] of this.parts[kind]) group.add(new THREE.Mesh(geo, mat));
      scene.add(group);
      const half = TREE_W[kind] / 2;
      Object.assign(camera, { left: -half, right: half, top: TREE_H[kind] + 0.8, bottom: 0 });
      camera.updateProjectionMatrix();
      target.viewport.set(i * size, 0, size, 512);
      target.scissor.set(i * size, 0, size, 512);
      target.scissorTest = true;
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      renderer.render(scene, camera);
      renderer.autoClear = true;
      scene.remove(group);
    });
    target.scissorTest = false;
    renderer.setRenderTarget(null);
    renderer.toneMapping = tone;

    this.farMaterial = new THREE.MeshLambertMaterial({
      map: target.texture,
      alphaTest: 0.35,
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    this.nearUniform = { value: this.near };
    this.farMaterial.onBeforeCompile = (s) => {
      s.uniforms.nearM = this.nearUniform;
      s.vertexShader = `uniform float nearM;attribute vec2 corner;\n${s.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec3 base=(modelMatrix*vec4(position,1.)).xyz;vec2 to=cameraPosition.xz-base.xz;float away=length(to);
        vec2 side=vec2(to.y,-to.x)/max(away,.001);
        float show=step(nearM,away);
        transformed.xz+=side*corner.x*show;transformed.y+=corner.y*show;`
      )}`;
      bothSidesLit(s);
    };
    this.target = target;
  }

  _addTile(tx, tz) {
    const trees = this.ground.treesInTile(tx, tz);
    const tile = { trees, mesh: null, tx, tz };
    this.tiles.set(`${tx},${tz}`, tile);
    if (trees.length === 0) return;
    const ox = tx * TREE_TILE_M;
    const oz = tz * TREE_TILE_M;
    const oy = trees[0].y;
    const p = [];
    const n = [];
    const uv = [];
    const corner = [];
    const col = [];
    const idx = [];
    trees.forEach((t, i) => {
      const k = KINDS.indexOf(t.kind);
      const w = (TREE_W[t.kind] / 2) * t.scale;
      const h = (TREE_H[t.kind] + 0.8) * t.scale;
      const shade = 0.78 + 0.35 * t.tint;
      for (const [a, b] of [[-1, 0], [1, 0], [1, 1], [-1, 1]]) {
        p.push(t.x - ox, t.y - oy - 0.3, t.z - oz);
        n.push(0, 1, 0);
        uv.push(k * 0.5 + (a + 1) * 0.25, b);
        corner.push(a * w, b * h);
        col.push(shade, shade, shade * 0.94);
      }
      idx.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
    });
    const geo = new THREE.BufferGeometry();
    const set = (name, arr, size) => geo.setAttribute(name, new THREE.Float32BufferAttribute(arr, size));
    set('position', p, 3);
    set('normal', n, 3);
    set('uv', uv, 2);
    set('corner', corner, 2);
    set('color', col, 3);
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    geo.boundingSphere.radius += 18;
    tile.mesh = new THREE.Mesh(geo, this.farMaterial);
    tile.mesh.position.set(ox, oy, oz);
    tile.mesh.matrixAutoUpdate = false;
    tile.mesh.updateMatrix();
    this.scene.add(tile.mesh);
  }

  _refreshPending(x, z) {
    const r = Math.ceil(this.far / TREE_TILE_M);
    const cx = Math.floor(x / TREE_TILE_M);
    const cz = Math.floor(z / TREE_TILE_M);
    this.pending = [];
    for (let k = -r; k <= r; k++) {
      for (let i = -r; i <= r; i++) {
        const d = Math.hypot(i, k);
        if (d <= r && !this.tiles.has(`${cx + i},${cz + k}`)) this.pending.push([d, cx + i, cz + k]);
      }
    }
    this.pending.sort((a, b) => b[0] - a[0]);
    for (const [key, t] of this.tiles) {
      if (Math.hypot(t.tx - cx, t.tz - cz) > r + 2) {
        if (t.mesh) {
          this.scene.remove(t.mesh);
          t.mesh.geometry.dispose();
        }
        this.tiles.delete(key);
      }
    }
  }

  _fillNear(x, z) {
    const used = { spruce: 0, leaf: 0 };
    const reach = this.near + 14;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const at = new THREE.Vector3();
    const size = new THREE.Vector3();
    const colour = new THREE.Color();
    const r = Math.ceil(reach / TREE_TILE_M);
    const cx = Math.floor(x / TREE_TILE_M);
    const cz = Math.floor(z / TREE_TILE_M);
    for (let k = -r; k <= r; k++) {
      for (let i = -r; i <= r; i++) {
        for (const t of this.tiles.get(`${cx + i},${cz + k}`)?.trees || []) {
          if (Math.hypot(t.x - x, t.z - z) > reach || used[t.kind] >= this.capacity) continue;
          const j = used[t.kind]++;
          m.compose(at.set(t.x, t.y - 0.3, t.z), q.setFromAxisAngle(up, t.turn), size.setScalar(t.scale));
          const shade = 0.78 + 0.35 * t.tint;
          colour.setRGB(shade, shade, shade * 0.94);
          for (const mesh of this.meshes[t.kind]) {
            mesh.setMatrixAt(j, m);
            mesh.setColorAt(j, colour);
          }
        }
      }
    }
    for (const kind of KINDS) {
      for (const mesh of this.meshes[kind]) {
        mesh.count = used[kind];
        mesh.instanceMatrix.needsUpdate = true;
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  _createGrass(shadows) {
    const q = new Quads();
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI;
      const [c, s] = [Math.cos(a) * 0.3, Math.sin(a) * 0.3];
      const n = [[0, 1, 0], [0, 1, 0], [0, 1, 0], [0, 1, 0]];
      q.add([[-c, 0, -s], [c, 0, s], [c, 0.4, s], [-c, 0.4, -s]], n);
    }
    const mat = new THREE.MeshLambertMaterial({ map: grassTexture(), alphaTest: 0.4, side: THREE.DoubleSide });
    sway(mat, 0.09, this.time);
    this.grass = new THREE.InstancedMesh(q.geometry(), mat, 16000);
    this.grass.count = 0;
    this.grass.frustumCulled = false;
    this.grass.receiveShadow = shadows;
    this.grass.setColorAt(0, new THREE.Color('white'));
    this.scene.add(this.grass);
  }

  _addGrassTile(tx, tz) {
    const tufts = [];
    for (let i = 0; i < 190; i++) {
      const r1 = hash2(tx * 131 + i, tz * 17 - i);
      const r2 = hash2(tx * 7 - i * 3, tz * 151 + i);
      const x = (tx + r1) * GRASS_TILE;
      const z = (tz + r2) * GRASS_TILE;
      if (noise2(x / 9, z / 9) + r1 * 0.9 < 0.1) continue;
      if (this.ground.roadDistance(x, z) < 4.5) continue;
      if (this.ground.inTunnel(x, z, 3)) continue;
      const y = this.ground.height(x, z);
      if (y < 2 || y / HEIGHT_FACTOR > 1650) continue;
      const water = this.ground.waterLevel(x, z);
      if (water != null && y < water + 0.2) continue;
      tufts.push({ x, y, z, s: 0.6 + r2 * 0.8, a: r1 * 6.3, dry: hash2(i, tx + tz * 5) });
    }
    this.grassTiles.set(`${tx},${tz}`, { tufts, tx, tz });
  }

  _updateGrass(x, z, stop) {
    const r = Math.ceil(this.grassRadius / GRASS_TILE);
    const cx = Math.floor(x / GRASS_TILE);
    const cz = Math.floor(z / GRASS_TILE);
    if (cx !== this.lastGrass.x || cz !== this.lastGrass.z) {
      this.lastGrass = { x: cx, z: cz };
      this.pendingGrass = [];
      for (const [key, t] of this.grassTiles) {
        if (Math.hypot(t.tx - cx, t.tz - cz) > r + 1.5) this.grassTiles.delete(key);
      }
      for (let k = -r; k <= r; k++) {
        for (let i = -r; i <= r; i++) {
          const d = Math.hypot(i, k);
          if (d <= r + 0.5 && !this.grassTiles.has(`${cx + i},${cz + k}`)) {
            this.pendingGrass.push([d, cx + i, cz + k]);
          }
        }
      }
      this.pendingGrass.sort((a, b) => b[0] - a[0]);
      this.grassDirty = true;
    }
    while (this.pendingGrass.length && performance.now() < stop) {
      const [, tx, tz] = this.pendingGrass.pop();
      this._addGrassTile(tx, tz);
      this.grassDirty = true;
    }
    if (!this.grassDirty || this.pendingGrass.length) return;
    this.grassDirty = false;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const colour = new THREE.Color();
    let n = 0;
    for (const { tufts } of this.grassTiles.values()) {
      for (const t of tufts) {
        if (n >= 16000) break;
        m.compose(new THREE.Vector3(t.x, t.y - 0.04, t.z), q.setFromAxisAngle(up, t.a), new THREE.Vector3(t.s, t.s, t.s));
        this.grass.setMatrixAt(n, m);
        this.grass.setColorAt(n, colour.setRGB(0.6 + t.dry * 0.4, 0.8 + t.dry * 0.12, 0.66));
        n++;
      }
    }
    this.grass.count = n;
    this.grass.instanceMatrix.needsUpdate = true;
    this.grass.instanceColor.needsUpdate = true;
  }

  update(x, z, seconds, budgetMs) {
    this.time.value = seconds;
    const moved = Math.hypot(x - this.last.x, z - this.last.z) > 10;
    if (moved) this._refreshPending(x, z);
    const stop = performance.now() + budgetMs;
    let nearChanged = moved;
    while (this.pending.length && performance.now() < stop) {
      const [d, tx, tz] = this.pending.pop();
      this._addTile(tx, tz);
      if (d * TREE_TILE_M < this.near + 200) nearChanged = true;
    }
    if (nearChanged) {
      this.last = { x, z };
      this._fillNear(x, z);
    }
    if (this.grassRadius) this._updateGrass(x, z, stop);
  }

  get busy() {
    return this.pending.length > 0 || this.pendingGrass.length > 0;
  }
}
