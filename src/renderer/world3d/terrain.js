/**
 * Terrain mesh with fine triangles near the rider and coarse ones far away (a quadtree).
 * Tiles are built a few rows per frame so that the picture never stutters.
 */
import { noise2, fbm } from '../../core/nordmarken-data.js';
import { HEIGHT_FACTOR } from '../../core/nordmarken-route.js';
import * as THREE from './three.js';
import { groundDetailTexture } from './textures.js';

const CELLS = 32;
const LEAF_M = 128;
const TOP_LEVEL = 6;
const TOP_M = LEAF_M * 2 ** TOP_LEVEL;
const KEEP_TILES = 420;

const smooth = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const C = (hex) => new THREE.Color(hex);
const COLOURS = {
  shore: C('#8f8567'),
  meadow: C('#66733a'),
  field: C('#8e8747'),
  forest: C('#3b4727'),
  alpine: C('#67753c'),
  heath: C('#74784a'),
  rock: C('#7d7870'),
  darkRock: C('#5f5c57'),
  snow: C('#eef2f5'),
};

function groundColour(out, x, z, h, slope) {
  const elev = h / HEIGHT_FACTOR;
  const patch = noise2(x / 47, z / 47) * 0.5 + noise2(x / 160 + 3, z / 160) * 0.5;
  // Same woodland noise as the trees: dark forest floor also where trees are too far to draw
  const wood = fbm(x / 340 + 31, z / 340 - 17, 3);
  const forest = smooth(0.35, 0.75, smooth(40, 260, elev) * 0.35 + 0.42 + wood * 1.5);
  out.copy(COLOURS.meadow).lerp(COLOURS.field, smooth(0.1, 0.5, patch) * (1 - smooth(120, 320, elev)));
  out.lerp(COLOURS.alpine, smooth(700, 1250, elev));
  out.lerp(COLOURS.forest, forest * 0.85 * (1 - smooth(1150, 1480, elev)));
  out.lerp(COLOURS.heath, smooth(1250, 1600, elev + patch * 120));
  out.lerp(COLOURS.shore, 1 - smooth(1, 5, elev));
  out.lerp(patch > 0 ? COLOURS.rock : COLOURS.darkRock, smooth(0.62, 0.95, slope + patch * 0.12));
  out.lerp(COLOURS.rock, 0.7 * smooth(1620, 1950, elev + patch * 260));
  out.lerp(COLOURS.snow, smooth(2010, 2230, elev + patch * 190) * (1 - smooth(0.7, 1.1, slope)));
}

function sharedIndex() {
  const n = CELLS + 1;
  const idx = [];
  for (let k = 0; k < CELLS; k++) {
    for (let i = 0; i < CELLS; i++) {
      const a = k * n + i;
      // The diagonal matches NordmarkenGround.meshHeight
      idx.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
    }
  }
  // Skirts hide the seams between tiles of different detail
  const ring = [];
  for (let i = 0; i < CELLS; i++) ring.push(i);
  for (let k = 0; k < CELLS; k++) ring.push(k * n + CELLS);
  for (let i = CELLS; i > 0; i--) ring.push(CELLS * n + i);
  for (let k = CELLS; k > 0; k--) ring.push(k * n);
  ring.forEach((a, j) => {
    const b = ring[(j + 1) % ring.length];
    const lowA = n * n + j;
    const lowB = n * n + ((j + 1) % ring.length);
    idx.push(a, b, lowA, b, lowB, lowA);
  });
  return { index: new THREE.BufferAttribute(new Uint16Array(idx), 1), ring };
}

export class Terrain {
  constructor(ground, scene, { detail, receiveShadow }) {
    this.ground = ground;
    this.scene = scene;
    this.detail = detail;
    this.receiveShadow = receiveShadow;
    this.tiles = new Map();
    this.queue = [];
    this.job = null;
    this.frame = 0;
    Object.assign(this, sharedIndex());
    this.detailTexture = groundDetailTexture();
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.material.onBeforeCompile = (s) => {
      s.uniforms.detail = { value: this.detailTexture };
      s.vertexShader = `varying vec3 wp;\n${s.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nwp=(modelMatrix*vec4(position,1.)).xyz;'
      )}`;
      s.fragmentShader = `uniform sampler2D detail;varying vec3 wp;\n${s.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float dist=length(wp-cameraPosition);
        float big=texture2D(detail,wp.xz/190.).r*2.;
        float mid=texture2D(detail,wp.xz/23.).r*2.;
        float fine=texture2D(detail,wp.xz/3.1).g*2.;
        float nearby=1.-smoothstep(30.,160.,dist);
        diffuseColor.rgb*=mix(1.,big,.55)*mix(1.,mid,.5*(1.-smoothstep(300.,1500.,dist)))*mix(1.,fine,.7*nearby);`
      )}`;
    };
    this.rockMaterial = this.material.clone(); // Same look, seen from both sides
    this.rockMaterial.side = THREE.DoubleSide;
    this.rockMaterial.onBeforeCompile = this.material.onBeforeCompile;
  }

  *_build(tile) {
    const { size, x0, z0 } = tile;
    const n = CELLS + 1;
    const cell = size / CELLS;
    const heights = new Float32Array((n + 2) * (n + 2));
    for (let k = -1; k <= n; k++) {
      for (let i = -1; i <= n; i++) {
        heights[(k + 1) * (n + 2) + i + 1] = this.ground.height(x0 + i * cell, z0 + k * cell, cell);
      }
      yield;
    }
    const count = n * n + this.ring.length;
    const pos = new Float32Array(count * 3);
    const nor = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const colour = new THREE.Color();
    const baseY = heights[(n + 3)];
    for (let k = 0; k < n; k++) {
      for (let i = 0; i < n; i++) {
        const at = (k + 1) * (n + 2) + i + 1;
        const h = heights[at];
        const dx = (heights[at - 1] - heights[at + 1]) / (2 * cell);
        const dz = (heights[at - n - 2] - heights[at + n + 2]) / (2 * cell);
        const len = Math.hypot(dx, 1, dz);
        const j = (k * n + i) * 3;
        pos.set([i * cell, h - baseY, k * cell], j);
        nor.set([dx / len, 1 / len, dz / len], j);
        groundColour(colour, x0 + i * cell, z0 + k * cell, h, Math.hypot(dx, dz));
        col.set([colour.r, colour.g, colour.b], j);
      }
      if (k % 4 === 3) yield;
    }
    this.ring.forEach((a, j) => {
      const b = (n * n + j) * 3;
      for (let c = 0; c < 3; c++) {
        pos[b + c] = pos[a * 3 + c];
        nor[b + c] = nor[a * 3 + c];
        col[b + c] = col[a * 3 + c];
      }
      pos[b + 1] -= 4 + cell * 1.2;
    });
    const geo = new THREE.BufferGeometry();
    geo.setIndex(this.index);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, this.material);
    mesh.position.set(x0, baseY, z0);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.receiveShadow = this.receiveShadow && size <= 256;
    mesh.visible = false;
    this.scene.add(mesh);
    tile.mesh = mesh;
  }

  _tile(level, i, k) {
    const key = `${level}/${i}/${k}`;
    let t = this.tiles.get(key);
    if (!t) {
      const size = LEAF_M * 2 ** level;
      t = { key, level, i, k, size, x0: i * size, z0: k * size, mesh: null, wantedAt: 0 };
      this.tiles.set(key, t);
    }
    t.wantedAt = this.frame;
    return t;
  }

  _distance(t, x, z) {
    const dx = Math.max(t.x0 - x, 0, x - t.x0 - t.size);
    const dz = Math.max(t.z0 - z, 0, z - t.z0 - t.size);
    return Math.hypot(dx, dz);
  }

  _visit(t, x, z) {
    const distance = this._distance(t, x, z);
    if (!t.mesh) this.queue.push({ t, rank: distance - t.level * 5000 });
    if (t.level > 0 && distance < t.size * this.detail) {
      const kids = [];
      for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        kids.push(this._tile(t.level - 1, t.i * 2 + a, t.k * 2 + b));
      }
      if (kids.every((q) => q.mesh)) {
        for (const q of kids) this._visit(q, x, z);
        return;
      }
      // Keep showing the coarse tile until all four finer ones are ready
      if (t.mesh) for (const q of kids) if (!q.mesh) this.queue.push({ t: q, rank: distance });
    }
    if (t.mesh) t.mesh.visible = true;
  }

  /** Chooses tiles for the camera position and builds missing ones for at most `budgetMs`. */
  update(x, z, budgetMs) {
    this.frame++;
    for (const t of this.tiles.values()) if (t.mesh) t.mesh.visible = false;
    this.queue = [];
    const reach = 3;
    for (let k = -2; k < 2; k++) {
      for (let i = -reach; i < reach; i++) this._visit(this._tile(TOP_LEVEL, i, k), x, z);
    }
    const stop = performance.now() + budgetMs;
    while (performance.now() < stop) {
      if (!this.job) {
        const next = this.queue.sort((a, b) => a.rank - b.rank).find((q) => !q.t.mesh);
        if (!next) break;
        this.job = this._build(next.t);
      }
      if (this.job.next().done) this.job = null;
    }
    if (this.tiles.size > KEEP_TILES) this._forgetOld();
  }

  get busy() {
    return this.queue.some((q) => !q.t.mesh);
  }

  _forgetOld() {
    for (const [key, t] of this.tiles) {
      if (t.level < TOP_LEVEL && this.frame - t.wantedAt > 600) {
        if (t.mesh) {
          this.scene.remove(t.mesh);
          t.mesh.geometry.dispose();
        }
        this.tiles.delete(key);
      }
    }
  }
}

export const TERRAIN_SPAN_M = TOP_M * 6;
