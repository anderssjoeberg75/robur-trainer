import { describe, expect, it } from 'vitest';
import { NORDMARKEN_ROUTES } from '../src/core/nordmarken-data.js';
import { NordmarkenGround } from '../src/core/nordmarken-ground.js';
import {
  HEIGHT_FACTOR,
  JUNCTION_NOTICE_M,
  NODES,
  RideNavigator,
  ROUTE_PRESETS,
  SECTIONS,
  sampleSection,
} from '../src/core/nordmarken-route.js';

const node = (name) => NODES.find((n) => n.name === name);
const between = (a, b) =>
  SECTIONS.find((s) => [s.from, s.to].sort().join() === [node(a).id, node(b).id].sort().join());
const ride = (nav, metres, step = 5) => {
  for (let d = 0; d < metres; d += step) nav.advance(step);
};

describe('Nordmarken road graph', () => {
  it('keeps all 145.3 km when roads are split at mid-road junctions', () => {
    const metres = SECTIONS.reduce((sum, s) => sum + s.lengthM, 0);
    expect(metres).toBeCloseTo(145300, 0);
    expect(new Set(SECTIONS.map((s) => s.roadId)).size).toBe(10);
  });

  it('has no dead ends: every junction leads on', () => {
    for (const n of NODES) {
      const ends = SECTIONS.flatMap((s) => [s.from, s.to]).filter((id) => id === n.id);
      expect(ends.length, n.name).toBeGreaterThanOrEqual(2);
    }
    expect(node('Kustkorset')).toBeTruthy(); // middle of Fjordvägen
    expect(node('Älvmynningen')).toBeTruthy(); // middle of Sjöstrandsleden
  });

  it('meets at the same place and height in every junction', () => {
    for (const s of SECTIONS) {
      for (const [id, d] of [[s.from, 0], [s.to, s.lengthM]]) {
        const p = sampleSection(s, d);
        const n = NODES[id];
        expect(Math.hypot(p.x - n.x, p.z - n.z), `${s.name} ${n.name}`).toBeLessThan(1);
        expect(Math.abs(p.elevM - n.elevM)).toBeLessThan(1);
      }
    }
  });

  it('moves evenly along the road: no jumps in position, height or grade', () => {
    for (const s of SECTIONS) {
      let prev = sampleSection(s, 0);
      for (let d = 5; d <= s.lengthM; d += 5) {
        const p = sampleSection(s, d);
        const moved = Math.hypot(p.x - prev.x, p.z - prev.z);
        expect(moved, `${s.name} at ${d}`).toBeGreaterThan(1.5);
        expect(moved, `${s.name} at ${d}`).toBeLessThan(11);
        expect(Math.abs(p.gradePct - prev.gradePct), `${s.name} at ${d}`).toBeLessThan(0.6);
        expect(p.tx * prev.tx + p.tz * prev.tz, `${s.name} bend at ${d}`).toBeGreaterThan(0.8);
        prev = p;
      }
    }
  });

  it('reports a grade that matches the real height gain', () => {
    const alpe = SECTIONS.find((s) => s.roadId === 'r7');
    let climbed = 0;
    for (let d = 5; d < alpe.lengthM; d += 10) climbed += sampleSection(alpe, d).gradePct / 10;
    expect(climbed).toBeGreaterThan(1090);
    expect(climbed).toBeLessThan(1150);
  });

  it('numbers the 21 bends of Stortoppen from 21 to 1', () => {
    const alpe = SECTIONS.find((s) => s.roadId === 'r7');
    expect(alpe.bends.map((b) => b.number)).toEqual(Array.from({ length: 21 }, (_, i) => 21 - i));
    for (let i = 1; i < 21; i++) expect(alpe.bends[i].distM).toBeGreaterThan(alpe.bends[i - 1].distM);
  });
});

describe('Riding and choosing at junctions', () => {
  it('offers only routes that hang together', () => {
    expect(ROUTE_PRESETS.length).toBeGreaterThanOrEqual(10);
    for (const r of NORDMARKEN_ROUTES) {
      expect(ROUTE_PRESETS.some((p) => p.id === r.id), r.name).toBe(true);
    }
    for (const p of ROUTE_PRESETS) {
      const nav = new RideNavigator(p.id);
      for (const [i, leg] of p.legs.entries()) {
        expect(nav.leg.section.id, `${p.name} leg ${i}`).toBe(leg.section.id);
        expect(nav.leg.dir).toBe(leg.dir);
        ride(nav, leg.section.lengthM - (nav.odoM - nav.leg.startM), 50);
        if (nav.leg.section.id === leg.section.id && i + 1 < p.legs.length) nav.advance(50);
      }
    }
  });

  it('continues seamlessly from Stortoppen onto Kalfjällsvägen without asking', () => {
    const nav = new RideNavigator('r7');
    ride(nav, 13795);
    expect(nav.junction).toBeNull();
    const before = nav.position;
    expect(before.elevM).toBeGreaterThan(1855);
    nav.advance(10);
    expect(nav.leg.section.roadId).toBe('r6');
    const after = nav.position;
    expect(Math.hypot(after.x - before.x, after.z - before.z)).toBeLessThan(30);
    ride(nav, 400);
    expect(nav.position.gradePct).toBeLessThan(-3);
  });

  it('announces a junction ahead with left and right choices', () => {
    const nav = new RideNavigator('r9'); // Kustkorset -> Älvutloppet
    const total = nav.leg.section.lengthM;
    ride(nav, total - JUNCTION_NOTICE_M - 50);
    expect(nav.junction).toBeNull();
    ride(nav, 100);
    const j = nav.junction;
    expect(j.name).toBe('Älvutloppet');
    expect(j.distanceM).toBeLessThanOrEqual(JUNCTION_NOTICE_M);
    expect(j.options.map((o) => o.turn)).toEqual(['left', 'right']);
    // Riding north along the Älvutloppet shore: Startbyn is east (right), Kustkorset west (left)
    expect(j.options[0].towards).toBe('Kustkorset');
    expect(j.options[1].towards).toBe('Startbyn');
  });

  it('follows the chosen turn', () => {
    for (const pick of [0, 1]) {
      const nav = new RideNavigator('r9');
      ride(nav, nav.leg.section.lengthM - 200);
      nav.chooseTurn(pick);
      expect(nav.junction.selected).toBe(pick);
      const wanted = nav.junction.options[pick].towards;
      ride(nav, 300);
      expect(NODES[nav.leg.toNode].name).toBe(wanted);
    }
  });

  it('steps the choice with left and right and stops at the outermost road', () => {
    const nav = new RideNavigator('r10'); // Älvmynningen -> Älvbron, three ways on
    ride(nav, nav.leg.section.lengthM - 200);
    expect(nav.junction.options.map((o) => o.turn)).toEqual(['left', 'straight', 'right']);
    nav.stepTurn(-1);
    nav.stepTurn(-1);
    nav.stepTurn(-1);
    expect(nav.junction.selected).toBe(0);
    nav.stepTurn(1);
    expect(nav.junction.selected).toBe(1);
  });

  it('never offers the road the rider just came from', () => {
    for (const p of ROUTE_PRESETS) {
      const nav = new RideNavigator(p.id);
      nav.advance(nav.leg.section.lengthM - 100);
      for (const o of nav.junction?.options || []) {
        expect(o.sectionId).not.toBe(nav.leg.section.id);
      }
    }
  });

  it('negates the grade when a road is ridden the other way', () => {
    const nav = new RideNavigator('r3'); // Startbyn -> Älvbron
    const s = between('Älvbron', 'Fjällkorset');
    const up = sampleSection(s, 3000).gradePct;
    expect(up).toBeGreaterThan(2);
    nav.startOn(s, -1);
    nav.advance(s.lengthM - 3000);
    expect(nav.position.gradePct).toBeCloseTo(-up, 1);
    const ahead = nav.sampleAt(nav.odoM + 5);
    const here = nav.position;
    expect((ahead.x - here.x) * here.tx + (ahead.z - here.z) * here.tz).toBeGreaterThan(0);
  });

  it('looks ahead through the junction along the selected road', () => {
    const nav = new RideNavigator('r9');
    ride(nav, nav.leg.section.lengthM - 50);
    nav.chooseTurn(0);
    const left = nav.sampleAt(nav.odoM + 300);
    nav.chooseTurn(1);
    const right = nav.sampleAt(nav.odoM + 300);
    expect(Math.hypot(left.x - right.x, left.z - right.z)).toBeGreaterThan(100);
  });

  it('never loses the rider on a very long ride', () => {
    const nav = new RideNavigator('r1');
    ride(nav, 400_000, 200);
    expect(nav.odoM).toBeCloseTo(400_000, 0);
    expect(Number.isFinite(nav.position.x)).toBe(true);
    expect(nav.legs.length).toBeLessThan(6);
  });
});

describe('Junctions are level', () => {
  it('meet on one flat surface, so that no road sticks up through another', () => {
    for (const s of SECTIONS) {
      for (const [node, at] of [[NODES[s.from], (m) => m], [NODES[s.to], (m) => s.lengthM - m]]) {
        for (let m = 0; m <= 12; m += 1) {
          const p = sampleSection(s, at(m));
          if (Math.hypot(p.x - node.x, p.z - node.z) > 6) break;
          expect(Math.abs(p.y - node.elevM * HEIGHT_FACTOR), `${s.id} ${node.name} ${m} m`).toBeLessThan(0.03);
        }
      }
    }
  });
});

describe('Place names in the app', () => {
  it('are Nordic everywhere the rider can see them', () => {
    const foreign = /alpe|huez|la\s*garde|oisans/i;
    const places = new NordmarkenGround().buildings().map((b) => b.place);
    const roads = SECTIONS.map((s) => s.name);
    for (const name of [...ROUTE_PRESETS.map((r) => r.name), ...roads, ...NODES.map((n) => n.name), ...places]) {
      expect(name).not.toMatch(foreign);
    }
    expect(places).toContain('Fjällgården');
    expect(places).toContain('Fjällbyn');
  });
});
