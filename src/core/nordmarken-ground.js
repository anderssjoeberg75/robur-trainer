/**
 * The ground of Nordmarken in real metres: terrain that carries every road, lakes and rivers
 * with bridges, and where buildings and trees may stand. No rendering here, so the rules
 * (nothing floats, nothing stands on a road or in water) can be tested.
 */
import {
  NORDMARKEN_LAKES,
  NORDMARKEN_RIVERS,
  fbm,
  hash2,
  mapToWorldXZ,
  noise2,
  terrainHeightAt,
} from './nordmarken-data.js';
import {
  HEIGHT_FACTOR,
  MAP_HEIGHT_TO_M,
  METRES_PER_UNIT,
  NODES,
  SECTIONS,
  sampleSection,
} from './nordmarken-route.js';

export const ROAD_HALF_WIDTH_M = 3.2;
export const WORLD_HALF_X = 19200;
export const WORLD_HALF_Z = 11200;
export const TREE_TILE_M = 128;

const MACRO_CELL = 80;
const NEAR_CELL = 64;
const NEAR_REACH = 120; // Exact road shaping ends here
const WIDE_REACH = 880; // The landscape leans towards the road height within this distance
const LAKE_RIM = 1.15;
const TREE_LINE_M = 1480;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const toMetres = (mx, my) => {
  const { x, z } = mapToWorldXZ(mx, my);
  return { x: x * METRES_PER_UNIT, z: z * METRES_PER_UNIT };
};

/** Points or segments hashed on a square grid, for quick neighbourhood searches. */
class PointGrid {
  constructor(cell) {
    this.cell = cell;
    this.map = new Map();
  }

  add(item) {
    const key = Math.floor(item.x / this.cell) * 65536 + Math.floor(item.z / this.cell);
    const bucket = this.map.get(key);
    if (bucket) bucket.push(item);
    else this.map.set(key, [item]);
  }

  forEachNear(x, z, reach, fn) {
    const x0 = Math.floor((x - reach) / this.cell);
    const x1 = Math.floor((x + reach) / this.cell);
    const z0 = Math.floor((z - reach) / this.cell);
    const z1 = Math.floor((z + reach) / this.cell);
    for (let i = x0; i <= x1; i++) {
      for (let k = z0; k <= z1; k++) {
        const bucket = this.map.get(i * 65536 + k);
        if (bucket) for (const item of bucket) fn(item);
      }
    }
  }
}

/** Distance from (x, z) to the piece a → a.next, and how far along it the foot lies. */
function toPiece(x, z, a) {
  const b = a.next;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1), 0, 1);
  const d = Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
  return { d, t };
}

export class NordmarkenGround {
  constructor() {
    this._buildRoadPieces();
    this._placeTunnel();
    this._buildMacro();
    this.lakes = [];
    this.rivers = [];
    this.bridges = [];
    this._buildLakes();
    this._buildRivers();
    this._buildings = null;
  }

  /* ---------- Roads ---------- */

  _buildRoadPieces() {
    this.roadPieces = new PointGrid(NEAR_CELL);
    this._coarseRoad = new PointGrid(WIDE_REACH);
    for (const section of SECTIONS) {
      const n = Math.ceil(section.lengthM / 7);
      let prev = null;
      for (let i = 0; i <= n; i++) {
        const distM = (i / n) * section.lengthM;
        const p = { ...sampleSection(section, distM), section, distM, next: null };
        if (prev) {
          prev.next = p;
          this.roadPieces.add(prev);
        }
        if (i % 14 === 0) this._coarseRoad.add(p);
        prev = p;
      }
    }
  }

  /** Nearest road within NEAR_REACH plus the road height to blend towards, or null. */
  _nearRoad(x, z) {
    let best = null;
    let bestD = NEAR_REACH;
    let sumW = 0;
    let sumY = 0;
    this.roadPieces.forEachNear(x, z, NEAR_REACH + 10, (a) => {
      const { d, t } = toPiece(x, z, a);
      if (d > NEAR_REACH) return;
      const w = 1 / (d * d + 0.3) ** 2;
      sumW += w;
      sumY += w * lerp(a.y, a.next.y, t);
      if (d < bestD) {
        bestD = d;
        best = a;
      }
    });
    return best ? { d: bestD, y: sumY / sumW, piece: best } : null;
  }

  /** Metres to the nearest road centre line; Infinity when none is near. */
  roadDistance(x, z) {
    return this._nearRoad(x, z)?.d ?? Infinity;
  }

  _placeTunnel() {
    const section = SECTIONS.find((s) => s.roadId === 'r8');
    const i = section.road.pts.findIndex((p) => /tunnel/i.test(p[3] || ''));
    const mid = (i / (section.road.pts.length - 1)) * section.lengthM;
    this.tunnel = { sectionId: section.id, fromM: mid - 70, toM: mid + 70 };
    this.tunnel.path = Array.from({ length: 41 }, (_, k) =>
      sampleSection(section, this.tunnel.fromM + k * 3.5)
    );
  }

  /* ---------- Terrain ---------- */

  _buildMacro() {
    const nx = (this._nx = (2 * WORLD_HALF_X) / MACRO_CELL + 1);
    const nz = (this._nz = (2 * WORLD_HALF_Z) / MACRO_CELL + 1);
    const macro = (this._macro = new Float32Array(nx * nz));
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const x = i * MACRO_CELL - WORLD_HALF_X;
        const z = k * MACRO_CELL - WORLD_HALF_Z;
        let h = terrainHeightAt(x / METRES_PER_UNIT, z / METRES_PER_UNIT) * MAP_HEIGHT_TO_M;
        let best = WIDE_REACH;
        let sumW = 0;
        let sumY = 0;
        this._coarseRoad.forEachNear(x, z, WIDE_REACH, (p) => {
          const d2 = (x - p.x) ** 2 + (z - p.z) ** 2;
          if (d2 > WIDE_REACH * WIDE_REACH) return;
          const w = 1 / (d2 + 2000) ** 2;
          sumW += w;
          sumY += w * p.y;
          best = Math.min(best, Math.sqrt(d2));
        });
        if (sumW > 0) h = lerp(sumY / sumW, h, smooth(60, WIDE_REACH, best));
        macro[k * nx + i] = h;
      }
    }
  }

  /** Smooth (cubic B-spline) height of the large landforms. */
  _macroHeight(x, z) {
    const u = clamp((x + WORLD_HALF_X) / MACRO_CELL, 1, this._nx - 3);
    const v = clamp((z + WORLD_HALF_Z) / MACRO_CELL, 1, this._nz - 3);
    const i = Math.floor(u);
    const k = Math.floor(v);
    const f = u - i;
    const g = v - k;
    const w = (t) => [
      (1 - t) ** 3 / 6,
      (3 * t ** 3 - 6 * t * t + 4) / 6,
      (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6,
      t ** 3 / 6,
    ];
    const wx = w(f);
    const wz = w(g);
    let sum = 0;
    for (let b = 0; b < 4; b++) {
      const row = (k + b - 1) * this._nx + i - 1;
      const m = this._macro;
      sum +=
        wz[b] * (wx[0] * m[row] + wx[1] * m[row + 1] + wx[2] * m[row + 2] + wx[3] * m[row + 3]);
    }
    return sum;
  }

  /** Land before roads and rivers: landforms, small hills and lake basins. */
  _natural(x, z) {
    const macro = this._macroHeight(x, z);
    const high = smooth(700, 1700, macro);
    const shore = clamp(Math.abs(macro) / 30, 0.08, 1);
    const hills = noise2(x / 230 + 7, z / 230 - 4) * 0.7 + noise2(x / 74, z / 74) * 0.24;
    const crags = 1 - 2 * Math.abs(noise2(x / 310 - 9, z / 310 + 3));
    let h = macro + shore * (hills * lerp(7, 16, high) + crags * 24 * high);
    h += noise2(x / 19, z / 19) * 0.35 * shore;
    for (const lake of this.lakes) {
      const q = Math.hypot((x - lake.x) / lake.rx, (z - lake.z) / lake.rz);
      if (q >= LAKE_RIM) continue;
      const bed = lake.levelM - 2 - 12 * (1 - Math.min(1, q));
      h = Math.min(h, lerp(bed, Math.max(h, lake.levelM + 1), smooth(0.72, LAKE_RIM, q)));
    }
    return h;
  }

  /**
   * Ground height in metres. `cell` is the mesh size the height is meant for: coarser meshes
   * need a wider level strip, otherwise their large triangles would cut through the road.
   */
  height(x, z, cell = 0) {
    let h = this._natural(x, z);
    const road = this._nearRoad(x, z);
    if (road) {
      const flat = ROAD_HALF_WIDTH_M + 1.6 + cell * 1.5;
      const t = smooth(flat, Math.max(NEAR_REACH, flat + 60), road.d);
      h = lerp(road.y - 0.12 - cell * 0.12, h, t);
      const { piece } = road;
      if (piece.section.id === this.tunnel.sectionId) {
        const along = Math.min(piece.distM - this.tunnel.fromM, this.tunnel.toM - piece.distM);
        const bump = smooth(-10, 25, along) * smooth(flat + 2, flat + 12, road.d);
        h += 30 * bump * (1 - smooth(45, NEAR_REACH, road.d));
      }
    }
    const river = this.rivers.length ? this.riverAt(x, z, 100) : null;
    if (river) {
      const r = Math.max(0, river.dist - river.width / 2);
      // Next to a road the bank is a steep wall, so that the river does not dig the road away
      const steep = road ? 1 - smooth(14, 60, road.d) : 0;
      const bank = river.y - 1.2 + r * lerp(0.35, 2.2, steep) + (r / 22) ** 2;
      if (bank < h) h = lerp(bank, h, smooth(70, 100, r));
    }
    return h;
  }

  /** Height of a rendered triangle mesh with the given cell size at (x, z). */
  meshHeight(x, z, cell) {
    const i = Math.floor(x / cell);
    const k = Math.floor(z / cell);
    const f = x / cell - i;
    const g = z / cell - k;
    const at = (a, b) => this.height((i + a) * cell, (k + b) * cell, cell);
    const h10 = at(1, 0);
    const h01 = at(0, 1);
    if (f + g <= 1) return at(0, 0) * (1 - f - g) + h10 * f + h01 * g;
    return at(1, 1) * (f + g - 1) + h10 * (1 - g) + h01 * (1 - f);
  }

  /* ---------- Water ---------- */

  _buildLakes() {
    const lakes = NORDMARKEN_LAKES.map((lk) => ({
      name: lk.name,
      ...toMetres(lk.mx, lk.my),
      rx: lk.rx * METRES_PER_UNIT,
      rz: lk.rz * METRES_PER_UNIT,
    }));
    for (const lake of lakes) {
      let level = Infinity;
      for (let i = 0; i < 96; i++) {
        const a = (i / 96) * Math.PI * 2;
        level = Math.min(
          level,
          this._natural(
            lake.x + Math.cos(a) * lake.rx * LAKE_RIM,
            lake.z + Math.sin(a) * lake.rz * LAKE_RIM
          )
        );
      }
      // A road along the shore must stay dry
      this.roadPieces.forEachNear(lake.x, lake.z, Math.max(lake.rx, lake.rz) * 1.3, (p) => {
        const q = Math.hypot((p.x - lake.x) / lake.rx, (p.z - lake.z) / lake.rz);
        if (q < LAKE_RIM + 0.1) level = Math.min(level, p.y - 3.5);
      });
      lake.levelM = Math.max(3, level - 0.5);
    }
    this.lakes = lakes;
  }

  _lakeAt(x, z) {
    return this.lakes.find(
      (l) => ((x - l.x) / l.rx) ** 2 + ((z - l.z) / l.rz) ** 2 < LAKE_RIM * LAKE_RIM
    );
  }

  _buildRivers() {
    const grid = new PointGrid(128);
    const rivers = [];
    for (const spec of NORDMARKEN_RIVERS) {
      const width = 5 + spec.width * 1.8;
      const control = spec.pts.map(([mx, my]) => {
        const p = toMetres(mx, my);
        // Two rivers pass exactly through a road junction on the map: lead them just beside it
        const onNode = NODES.some((n) => Math.hypot(n.x - p.x, n.z - p.z) < 60);
        return onNode ? { x: p.x, z: p.z + 130 } : p;
      });
      const points = [];
      const at = (i) => control[clamp(i, 0, control.length - 1)];
      for (let i = 0; i < control.length - 1; i++) {
        const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
        const n = Math.ceil(Math.hypot(c.x - b.x, c.z - b.z) / 8);
        for (let k = i === 0 ? 0 : 1; k <= n; k++) {
          const t = k / n;
          const cr = (p, q, r, s) =>
            0.5 * (2 * q + (r - p) * t + (2 * p - 5 * q + 4 * r - s) * t * t + (3 * q - p - 3 * r + s) * t ** 3);
          points.push({ x: cr(a.x, b.x, c.x, d.x), z: cr(a.z, b.z, c.z, d.z), y: 0 });
        }
      }
      let y = Infinity;
      for (const p of points) {
        let here = this._natural(p.x, p.z) - 1.5;
        const lake = this._lakeAt(p.x, p.z);
        if (lake) here = Math.min(here, lake.levelM);
        const road = this._nearRoad(p.x, p.z);
        if (road && road.d < width / 2 + 8) {
          here = Math.min(here, road.y - 3.4);
          p.roadD = road.d;
          p.road = road;
        }
        y = Math.min(y, here);
        p.y = Math.max(0.05, y);
        y = p.y;
      }
      const river = { name: spec.name, width, points };
      points.forEach((p, i) => {
        p.next = points[i + 1] || { ...p };
        p.river = river;
        if (i < points.length - 1) grid.add(p);
      });
      this._addBridges(river);
      rivers.push(river);
    }
    this._riverGrid = grid;
    this.rivers = rivers;
  }

  _addBridges(river) {
    let run = [];
    const finish = () => {
      if (run.length === 0) return;
      const p = run.reduce((a, b) => (a.roadD <= b.roadD ? a : b));
      run = [];
      if (p.roadD > 5) return;
      const road = p.road.piece;
      const len = Math.hypot(p.next.x - p.x, p.next.z - p.z) || 1;
      const cross = Math.abs(((p.next.x - p.x) * road.tz - (p.next.z - p.z) * road.tx) / len);
      this.bridges.push({
        river: river.name,
        x: p.x,
        z: p.z,
        tx: road.tx,
        tz: road.tz,
        roadY: p.road.y,
        waterY: p.y,
        sectionId: road.section.id,
        distM: road.distM,
        lengthM: Math.min(70, (river.width + 12) / Math.max(0.25, cross)),
      });
    };
    for (const p of river.points) {
      if (p.roadD != null) run.push(p);
      else finish();
    }
    finish();
  }

  /** The river within `pad` metres of its bank at (x, z), or null. */
  riverAt(x, z, pad = 0) {
    let best = null;
    let bestD = Infinity;
    let bestT = 0;
    this._riverGrid.forEachNear(x, z, pad + 20, (p) => {
      const { d, t } = toPiece(x, z, p);
      if (d < bestD) [best, bestD, bestT] = [p, d, t];
    });
    if (!best || bestD > best.river.width / 2 + pad) return null;
    return {
      dist: bestD,
      y: lerp(best.y, best.next.y, bestT),
      width: best.river.width,
      name: best.river.name,
    };
  }

  /** Water surface at (x, z) if a lake, river or the sea reaches there, otherwise null. */
  waterLevel(x, z) {
    const river = this.riverAt(x, z, 0);
    if (river && !(this.roadDistance(x, z) < ROAD_HALF_WIDTH_M + 1)) return river.y;
    const lake = this._lakeAt(x, z);
    if (lake) return lake.levelM;
    return this.height(x, z) < 0 ? 0 : null;
  }

  /* ---------- Buildings ---------- */

  buildings() {
    if (!this._buildings) this._buildings = placeBuildings(this);
    return this._buildings;
  }

  _buildingNear(x, z, margin) {
    if (!this._buildingGrid) {
      this._buildingGrid = new PointGrid(TREE_TILE_M);
      for (const b of this.buildings()) this._buildingGrid.add(b);
    }
    let hit = false;
    this._buildingGrid.forEachNear(x, z, 40, (b) => {
      if (Math.hypot(b.x - x, b.z - z) < Math.hypot(b.width, b.depth) / 2 + margin) hit = true;
    });
    return hit;
  }

  /* ---------- Trees ---------- */

  /** Trees in one 128 m tile. Deterministic: the same tile always gives the same forest. */
  /** Under the rock of the tunnel, or within `pad` metres of its ends and sides. */
  inTunnel(x, z, pad) {
    const { path } = this.tunnel;
    return path.some((p) => Math.hypot(p.x - x, p.z - z) < 4 + pad);
  }

  treesInTile(tx, tz) {
    const out = [];
    const n = 11;
    const step = TREE_TILE_M / n;
    for (let k = 0; k < n; k++) {
      for (let i = 0; i < n; i++) {
        const seedX = tx * n + i;
        const seedZ = tz * n + k;
        const r1 = hash2(seedX, seedZ);
        const r2 = hash2(seedX + 7919, seedZ - 104729);
        const r3 = hash2(seedX - 15485, seedZ + 32452);
        const x = (tx * TREE_TILE_M) + (i + 0.1 + 0.8 * r1) * step;
        const z = (tz * TREE_TILE_M) + (k + 0.1 + 0.8 * r2) * step;
        const wood = fbm(x / 340 + 31, z / 340 - 17, 3);
        const macroM = this._macroHeight(x, z) / HEIGHT_FACTOR;
        if (macroM > TREE_LINE_M + 60 || macroM < -5) continue;
        // Open fields in the valleys, closed forest on the slopes, sparse near the tree line
        const forest = smooth(40, 260, macroM) * 0.35 + 0.42 + wood * 1.5;
        const thin = 1 - 0.8 * smooth(1150, TREE_LINE_M, macroM);
        if (r3 > clamp(forest, 0.04, 0.95) * thin) continue;
        if (this.roadDistance(x, z) < ROAD_HALF_WIDTH_M + 3.5) continue;
        if (this.inTunnel(x, z, 24)) continue;
        const y = this.height(x, z);
        const elevM = y / HEIGHT_FACTOR;
        if (elevM < 2.5 || elevM > TREE_LINE_M) continue;
        if (this.riverAt(x, z, 5)) continue;
        const lake = this._lakeAt(x, z);
        if (lake && y < lake.levelM + 0.6) continue;
        if (this._buildingNear(x, z, 3)) continue;
        const leafShare = elevM < 60 ? 0.45 : elevM < 500 ? 0.22 : elevM < 1280 ? 0.34 : 0.05;
        const r4 = hash2(seedX + 331, seedZ + 773);
        const alt = 1 - 0.5 * smooth(950, TREE_LINE_M, elevM);
        out.push({
          x,
          y,
          z,
          elevM,
          kind: r4 < leafShare ? 'leaf' : 'spruce',
          scale: (0.62 + 0.6 * hash2(seedX - 97, seedZ + 41)) * alt,
          turn: r1 * Math.PI * 2,
          tint: r2,
        });
      }
    }
    return out;
  }
}

/* ---------- Villages ---------- */

const SIZES = {
  house: [9.5, 7.5],
  barn: [19, 10],
  church: [21, 9.5],
  lighthouse: [6, 6],
  chalet: [12, 9.5],
  lodge: [22, 13],
  pylon: [2, 2],
};

const RED = '#8f2f25';
const OCHRE = '#c98a3a';
const WHITE = '#e4e2da';
const BROWN = '#6d4a34';
const GREY = '#7d858c';

/** Village centre on the map, then buildings around it: [kind, metres east, metres south, colour]. */
const VILLAGES = [
  {
    place: 'Startbyn',
    at: [222, 194],
    list: [
      ['church', -70, 55], ['house', -30, 28, RED], ['house', 6, 30, WHITE], ['house', 42, 26, RED],
      ['house', -22, -30, OCHRE], ['house', 20, -28, RED], ['house', 58, -26, WHITE],
      ['house', 78, 28, RED], ['house', -8, 62, GREY], ['house', 36, 60, OCHRE],
      ['house', -96, -30, RED], ['house', 104, -30, OCHRE], ['house', -120, 34, WHITE],
    ],
  },
  {
    place: 'Hamnbyn',
    at: [114, 52],
    list: [
      ['house', 24, -30, RED], ['house', 28, 8, OCHRE], ['house', 30, 44, RED], ['house', -26, 24, WHITE],
      ['house', -28, -14, RED], ['house', 60, -10, GREY], ['house', 32, 82, WHITE], ['house', -30, 64, RED],
    ],
  },
  { place: 'Västerudden', at: [62, 158], list: [['house', 30, 20, RED], ['house', 28, -40, OCHRE], ['house', -26, 60, RED]] },
  { place: 'Kap Nordmark', at: [58, 192], list: [['lighthouse', -55, 0], ['house', -24, 40, WHITE]] },
  { place: 'Södra Viken', at: [104, 218], list: [['house', 0, 28, RED], ['house', 44, 30, WHITE], ['house', -40, -26, OCHRE]] },
  {
    place: 'Norra Viken',
    at: [302, 84],
    list: [
      ['house', -40, 26, RED], ['house', 38, 30, OCHRE], ['house', 0, -44, WHITE], ['house', 60, -34, RED],
      ['house', -66, -30, GREY], ['house', -90, 28, RED],
    ],
  },
  { place: 'Västra gården', at: [292, 236], list: [['barn', 0, 45], ['house', 42, 40, OCHRE]] },
  { place: 'Mellangården', at: [396, 242], list: [['barn', 0, 42], ['house', 40, 36, RED]] },
  { place: 'Dalgården', at: [498, 236], list: [['barn', 10, 45], ['house', -34, 38, WHITE]] },
  { place: 'Älvgården', at: [448, 167], list: [['barn', -20, 46], ['house', 30, 40, RED], ['house', 60, -36, OCHRE]] },
  { place: 'Skogsåsen', at: [496, 81], list: [['house', 0, -34, RED], ['house', -46, 32, BROWN]] },
  { place: 'Vattenfallet', at: [548, 150], list: [['house', 14, -36, GREY], ['house', -30, 34, BROWN]] },
  {
    place: 'Fjällkorset',
    at: [628, 144],
    list: [
      ['chalet', -46, -34], ['chalet', -42, 34, 2], ['chalet', 0, 48], ['chalet', 40, 40],
      ['chalet', -90, -28], ['chalet', -86, 38, 2], ['chalet', 10, -52],
    ],
  },
  { place: 'Fjällgården', at: [692, 118], list: [['chalet', 40, 10], ['chalet', 36, 46], ['chalet', -10, -44], ['chalet', -52, 40]] },
  {
    place: 'Fjällbyn',
    at: [722, 64],
    list: [
      ['church', -44, 20], ['chalet', 30, 30, 2], ['chalet', -34, -30], ['chalet', 24, -34],
      ['chalet', -80, -12], ['chalet', 66, 8, 2], ['chalet', -70, 52],
    ],
  },
  { place: 'Fjällsjön', at: [606, 40], list: [['lodge', 0, -44]] },
  {
    place: 'Stortoppen',
    at: [752, 39],
    list: [
      ['lodge', 40, 40], ['chalet', -40, 36, 2], ['chalet', 46, -36, 2], ['chalet', -10, 66, 2],
      ['chalet', 86, 10, 2], ['chalet', -78, 40], ['pylon', 90, 60], ['pylon', 90, 125], ['pylon', 90, 190],
      ['pylon', 90, 255],
    ],
  },
];

function placeBuildings(ground) {
  const placed = [];
  for (const village of VILLAGES) {
    const wish = toMetres(...village.at);
    // The village lies by its road: use the closest point of any road as its centre
    let hub = null;
    let hubD = Infinity;
    ground.roadPieces.forEachNear(wish.x, wish.z, 900, (p) => {
      const d = Math.hypot(p.x - wish.x, p.z - wish.z);
      if (d < hubD) [hub, hubD] = [p, d];
    });
    for (const [kind, east, south, extra] of village.list) {
      const spot = findSpot(ground, placed, kind, hub.x + east, hub.z + south);
      if (!spot) continue;
      placed.push({
        kind,
        place: village.place,
        stories: kind === 'chalet' ? (extra ?? 1) : 1,
        colour: kind === 'house' ? extra : null,
        ...spot,
      });
    }
  }
  return placed;
}

/** Closest place to (x, z) that is dry, fairly level, off the road and free from other buildings. */
function findSpot(ground, placed, kind, x, z) {
  const [width, depth] = SIZES[kind];
  const reach = Math.hypot(width, depth) / 2;
  for (const maxDrop of [2.2, 4, 6.5]) {
    for (let r = 0; r <= 240; r += 8) {
      const n = r === 0 ? 1 : Math.ceil((r * Math.PI) / 10);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const cx = x + Math.cos(a) * r;
        const cz = z + Math.sin(a) * r;
        const road = ground._nearRoad(cx, cz);
        if (road && road.d < reach + ROAD_HALF_WIDTH_M + 3) continue;
        if (placed.some((b) => Math.hypot(b.x - cx, b.z - cz) < reach + Math.hypot(b.width, b.depth) / 2 + 2)) {
          continue;
        }
        // Buildings line up with their road
        const rotY = road ? Math.atan2(-road.piece.tz, road.piece.tx) : 0;
        const c = Math.cos(rotY);
        const s = Math.sin(rotY);
        let lo = Infinity;
        let hi = -Infinity;
        let dry = !ground.riverAt(cx, cz, reach + 4);
        for (let k = 0; dry && k < 9; k++) {
          const lx = ((k % 3) - 1) * (width / 2);
          const lz = (Math.floor(k / 3) - 1) * (depth / 2);
          const px = cx + lx * c + lz * s;
          const pz = cz - lx * s + lz * c;
          const h = ground.height(px, pz);
          const lake = ground._lakeAt(px, pz);
          if (h < 1.2 || (lake && h < lake.levelM + 1)) dry = false;
          lo = Math.min(lo, h);
          hi = Math.max(hi, h);
        }
        if (!dry || hi - lo > maxDrop) continue;
        return { x: cx, y: hi + 0.05, z: cz, rotY, width, depth, foundationM: hi - lo + 1 };
      }
    }
  }
  return null;
}
