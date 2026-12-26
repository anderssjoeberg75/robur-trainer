import { describe, expect, it } from 'vitest';
import {
  NORDMARKEN_LAKES,
  NORDMARKEN_RIVERS,
  NORDMARKEN_ROUTES,
  NORDMARKEN_TOTAL_KM,
  findClearBuildingPosition,
  sampleRoad3D,
  terrainHeightAt,
} from '../3d/nordmarken/nordmarken-data.js';

describe('Nordmarken 3D World Data & Terrain Model (145.3 km)', () => {
  it('defines 10 interconnected roads totaling 145.3 km including Alpe d Huez Stortoppen and 29.5 km Kalfjällsvägen', () => {
    expect(NORDMARKEN_ROUTES).toHaveLength(10);
    const sumKm = Number(
      NORDMARKEN_ROUTES.reduce((acc, r) => acc + r.km, 0).toFixed(1)
    );
    expect(sumKm).toBe(145.3);
    expect(NORDMARKEN_TOTAL_KM).toBe(145.3);

    const alpe = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
    expect(alpe).toBeTruthy();
    expect(alpe.km).toBe(13.8);
    expect(alpe.pts[0][2]).toBe(740);
    expect(alpe.pts.at(-1)[2]).toBe(1860);
    // 21 switchbacks -> 22 control points (Kurva 21..1 + summit)
    expect(alpe.pts).toHaveLength(22);

    const kalfjall = NORDMARKEN_ROUTES.find((r) => r.id === 'r6');
    expect(kalfjall).toBeTruthy();
    expect(kalfjall.km).toBe(29.5);
    // Starts at exact summit of Stortoppen (1 860 m)
    expect(kalfjall.pts[0][0]).toBe(alpe.pts.at(-1)[0]);
    expect(kalfjall.pts[0][1]).toBe(alpe.pts.at(-1)[1]);
    expect(kalfjall.pts[0][2]).toBe(1860);
  });

  it('samples smooth 3D world coordinates, elevation, and realistic grade along any road', () => {
    const alpe = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
    const start = sampleRoad3D(alpe, 0);
    const mid = sampleRoad3D(alpe, 6.9);
    const top = sampleRoad3D(alpe, 13.8);

    expect(start.elevM).toBeCloseTo(740, 0);
    expect(top.elevM).toBeCloseTo(1860, 0);
    expect(mid.elevM).toBeGreaterThan(1100);
    expect(mid.elevM).toBeLessThan(1550);
    expect(mid.gradePct).toBeGreaterThan(4);
    expect(mid.gradePct).toBeLessThan(15);
    expect(Math.hypot(mid.tx, mid.tz)).toBeGreaterThan(0.5);
  });

  it('produces lower elevation in the western fjord, solid land on Västerhalvön peninsula, and high alpine elevation at Stortoppen', () => {
    const alpe = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
    const top = sampleRoad3D(alpe, 13.8);
    const fjordH = terrainHeightAt(-395, 80);
    const peninsulaH = terrainHeightAt(-340, 80);
    const summitH = terrainHeightAt(top.x, top.z);

    expect(fjordH).toBeLessThan(0); // Underwater western fjord
    expect(peninsulaH).toBeGreaterThan(0); // Solid Nordic coastal peninsula
    expect(summitH).toBeGreaterThan(120); // Scaled 3D alpine peak well above sea level
  });

  it('pushes any building placed on or too close to a road cleanly clear of all roadbeds', () => {
    const startRoad = NORDMARKEN_ROUTES.find((r) => r.id === 'r1');
    const onRoad = sampleRoad3D(startRoad, 9.0);
    const roadPts = NORDMARKEN_ROUTES.flatMap((r) => {
      const arr = [];
      for (let i = 0; i <= 40; i++) arr.push(sampleRoad3D(r, (i / 40) * r.km));
      return arr;
    });

    const placed = findClearBuildingPosition(onRoad.x, onRoad.z, 3.0, roadPts);
    expect(placed).not.toBeNull();
    let minDist = Infinity;
    for (const p of roadPts) {
      const d = Math.hypot(placed.x - p.x, placed.z - p.z);
      if (d < minDist) minDist = d;
    }
    expect(minDist).toBeGreaterThanOrEqual(9.0);
  });

  it('defines multiple lakes/tarns and interconnected rivers/streams across lowlands and mountains', () => {
    expect(NORDMARKEN_LAKES.length).toBeGreaterThanOrEqual(4);
    expect(NORDMARKEN_RIVERS.length).toBeGreaterThanOrEqual(4);
    for (const r of NORDMARKEN_RIVERS) {
      expect(r.pts.length).toBeGreaterThanOrEqual(3);
      expect(r.width).toBeGreaterThan(0);
    }
  });

  it('uses authentic Nordic place names throughout the climb and road network without French names', () => {
    const frenchPattern = /alpe\s*d['’]?huez|la\s*garde|huez-byn|bourg-d['’]?oisans/i;
    for (const route of NORDMARKEN_ROUTES) {
      expect(route.name).not.toMatch(frenchPattern);
      expect(route.desc).not.toMatch(frenchPattern);
      for (const pt of route.pts) {
        if (pt[3]) expect(pt[3]).not.toMatch(frenchPattern);
      }
    }

    const stortoppen = NORDMARKEN_ROUTES.find((r) => r.id === 'r7');
    const labels = stortoppen.pts.map((p) => p[3] || '');
    expect(labels.some((l) => l.includes('Fjällgården'))).toBe(true);
    expect(labels.some((l) => l.includes('Fjällbyn'))).toBe(true);
  });
});
