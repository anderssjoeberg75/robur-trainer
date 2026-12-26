import { beforeAll, describe, expect, it } from 'vitest';
import { NORDMARKEN_LAKES, NORDMARKEN_RIVERS, NORDMARKEN_ROUTES } from '../src/core/nordmarken-data.js';
import { NordmarkenGround, ROAD_HALF_WIDTH_M } from '../src/core/nordmarken-ground.js';
import { SECTIONS, sampleSection } from '../src/core/nordmarken-route.js';

let ground;
let buildings;
beforeAll(() => {
  ground = new NordmarkenGround();
  buildings = ground.buildings();
}, 60_000);

const eachRoadPoint = (step, fn) => {
  for (const s of SECTIONS) {
    for (let d = 0; d <= s.lengthM; d += step) fn(sampleSection(s, d), s, d);
  }
};

describe('Roads and terrain', () => {
  it('the ground never cuts through a road, at any mesh detail near the rider', () => {
    let worst = -Infinity;
    let where = '';
    eachRoadPoint(35, (p, s, d) => {
      for (const side of [-1, 0, 1]) {
        const x = p.x - p.tz * side * ROAD_HALF_WIDTH_M;
        const z = p.z + p.tx * side * ROAD_HALF_WIDTH_M;
        for (const cell of [4, 8, 16]) {
          const over = ground.meshHeight(x, z, cell) - p.y;
          if (over > worst) [worst, where] = [over, `${s.name} ${d} m, cell ${cell}`];
        }
      }
    });
    expect(worst, where).toBeLessThan(0);
  });

  it('roads rest on the ground except where a bridge crosses a river', () => {
    const floating = [];
    eachRoadPoint(35, (p, s, d) => {
      const gap = p.y - ground.height(p.x, p.z);
      const nearBridge = ground.bridges.some((b) => Math.hypot(b.x - p.x, b.z - p.z) < b.lengthM / 2 + 30);
      if (gap > 0.6 && !nearBridge) floating.push(`${s.name} ${d} m: ${gap.toFixed(1)} m`);
    });
    expect(floating).toEqual([]);
  });

  it('every road stays above the water', () => {
    eachRoadPoint(50, (p, s, d) => {
      const water = ground.waterLevel(p.x, p.z);
      if (water != null) expect(p.y - water, `${s.name} ${d} m`).toBeGreaterThan(1);
    });
  });

  it('is continuous: no cliffs caused by the road blending', () => {
    eachRoadPoint(300, (p, s, d) => {
      const { sectionId, fromM, toM } = ground.tunnel;
      if (s.id === sectionId && d > fromM - 60 && d < toM + 60) return; // Rock face, on purpose
      let prev = null;
      for (let off = 6; off < 160; off += 4) {
        const h = ground.height(p.x - p.tz * off, p.z + p.tx * off);
        const river = ground.riverAt(p.x - p.tz * off, p.z + p.tx * off, 40);
        if (prev != null && !river) expect(Math.abs(h - prev), `${s.name} ${d} m, ${off} m out`).toBeLessThan(12);
        prev = river ? null : h;
      }
    });
  });
});

describe('Lakes and rivers', () => {
  it('keeps four inland lakes with water above their bed, plus Nordmarkssjön and the fjord', () => {
    expect(ground.lakes).toHaveLength(NORDMARKEN_LAKES.length);
    for (const lake of ground.lakes) {
      expect(ground.waterLevel(lake.x + 60, lake.z + 60) ?? ground.waterLevel(lake.x, lake.z), lake.name)
        .toBeCloseTo(lake.levelM, 1);
      let wet = 0;
      for (let i = 0; i < 400; i++) {
        const a = i * 2.4;
        const r = Math.sqrt(i / 400) * 0.8;
        const x = lake.x + Math.cos(a) * r * lake.rx;
        const z = lake.z + Math.sin(a) * r * lake.rz;
        if (ground.height(x, z) < lake.levelM) wet++;
      }
      expect(wet / 400, lake.name).toBeGreaterThan(0.5);
    }
    expect(ground.waterLevel((254 - 410) * 40, (132 - 141) * 1.42 * 40)).toBe(0);
  });

  it('lets all five rivers run downhill, below their banks', () => {
    expect(ground.rivers).toHaveLength(NORDMARKEN_RIVERS.length);
    for (const river of ground.rivers) {
      for (let i = 1; i < river.points.length; i++) {
        expect(river.points[i].y, river.name).toBeLessThanOrEqual(river.points[i - 1].y + 1e-6);
      }
      for (const p of river.points) {
        expect(ground.height(p.x, p.z), river.name).toBeLessThan(p.y);
      }
    }
  });

  it('passes every river under the road with a bridge', () => {
    expect(ground.bridges.length).toBeGreaterThanOrEqual(4);
    for (const b of ground.bridges) {
      expect(b.roadY - b.waterY, b.river).toBeGreaterThanOrEqual(2.5);
      expect(ground.height(b.x, b.z)).toBeLessThan(b.waterY);
    }
  });
});

describe('Buildings', () => {
  const corners = (b) => {
    const c = Math.cos(b.rotY);
    const s = Math.sin(b.rotY);
    return [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]].map(([i, k]) => {
      const lx = (i * b.width) / 2;
      const lz = (k * b.depth) / 2;
      return { x: b.x + lx * c + lz * s, z: b.z - lx * s + lz * c };
    });
  };

  it('fills villages, farms, the lighthouse cape and the ski resort', () => {
    const kinds = new Set(buildings.map((b) => b.kind));
    for (const k of ['house', 'barn', 'church', 'lighthouse', 'chalet', 'lodge', 'pylon']) {
      expect(kinds.has(k), k).toBe(true);
    }
    expect(buildings.length).toBeGreaterThan(60);
    for (const place of ['Startbyn', 'Hamnbyn', 'Norra Viken', 'Fjällkorset', 'Fjällgården', 'Fjällbyn', 'Stortoppen']) {
      expect(buildings.filter((b) => b.place === place).length, place).toBeGreaterThanOrEqual(3);
    }
    expect(buildings.filter((b) => b.kind === 'church').map((b) => b.place)).toContain('Fjällbyn');
  });

  it('never floats: the floor meets the ground and the foundation reaches below it', () => {
    for (const b of buildings) {
      const hs = corners(b).map((c) => ground.height(c.x, c.z));
      expect(b.y, `${b.kind} ${b.place}`).toBeGreaterThanOrEqual(Math.max(...hs) - 0.05);
      expect(b.y - b.foundationM, `${b.kind} ${b.place}`).toBeLessThan(Math.min(...hs));
      expect(b.foundationM, `${b.kind} ${b.place}`).toBeLessThan(8);
    }
  });

  it('never stands on a road', () => {
    for (const b of buildings) {
      const reach = Math.hypot(b.width, b.depth) / 2;
      expect(ground.roadDistance(b.x, b.z), `${b.kind} ${b.place}`).toBeGreaterThan(reach + ROAD_HALF_WIDTH_M);
    }
  });

  it('never stands in water', () => {
    for (const b of buildings) {
      for (const c of corners(b)) {
        const w = ground.waterLevel(c.x, c.z);
        if (w != null) expect(ground.height(c.x, c.z), `${b.kind} ${b.place}`).toBeGreaterThan(w + 0.3);
      }
    }
  });

  it('never stands inside another building', () => {
    buildings.forEach((a, i) => {
      for (const b of buildings.slice(i + 1)) {
        const need = (Math.min(a.width, a.depth) + Math.min(b.width, b.depth)) / 2;
        expect(Math.hypot(a.x - b.x, a.z - b.z), `${a.kind}/${b.kind} ${a.place}`).toBeGreaterThan(need);
      }
    });
  });
});

describe('Trees', () => {
  it('never grow inside the tunnel', () => {
    const { sectionId, fromM, toM } = ground.tunnel;
    const s = SECTIONS.find((q) => q.id === sectionId);
    for (let d = fromM; d <= toM; d += 5) {
      const p = sampleSection(s, d);
      expect(ground.inTunnel(p.x, p.z, 0)).toBe(true);
      for (const t of ground.treesInTile(Math.floor(p.x / 128), Math.floor(p.z / 128))) {
        expect(Math.hypot(t.x - p.x, t.z - p.z)).toBeGreaterThan(12);
      }
    }
    const outside = sampleSection(s, fromM - 60);
    expect(ground.inTunnel(outside.x, outside.z, 6)).toBe(false);
  });

  it('stand on dry ground, off the roads and clear of buildings, up to the tree line', () => {
    const alpe = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
    expect(alpe).toBeTruthy();
    let count = 0;
    for (const s of SECTIONS) {
      const p = sampleSection(s, s.lengthM / 2);
      for (const t of ground.treesInTile(Math.floor(p.x / 128), Math.floor(p.z / 128))) {
        count++;
        expect(ground.roadDistance(t.x, t.z)).toBeGreaterThan(ROAD_HALF_WIDTH_M + 2);
        expect(t.y).toBeCloseTo(ground.height(t.x, t.z), 5);
        const w = ground.waterLevel(t.x, t.z);
        if (w != null) expect(t.y).toBeGreaterThan(w);
        expect(t.elevM).toBeLessThan(1500);
        for (const b of buildings) {
          expect(Math.hypot(b.x - t.x, b.z - t.z)).toBeGreaterThan(Math.min(b.width, b.depth) / 2);
        }
      }
    }
    expect(count).toBeGreaterThan(500);
  });

  it('are the same every time', () => {
    expect(ground.treesInTile(3, 4)).toEqual(new NordmarkenGround().treesInTile(3, 4));
  });
});

describe('Klipptunneln', () => {
  it('lies on Södra Passvägen', () => {
    const s = SECTIONS.find((x) => x.roadId === 'r8');
    expect(ground.tunnel.sectionId).toBe(s.id);
    expect(ground.tunnel.toM - ground.tunnel.fromM).toBeGreaterThan(80);
    expect(ground.tunnel.fromM).toBeGreaterThan(0);
    expect(ground.tunnel.toM).toBeLessThan(s.lengthM);
  });
});
