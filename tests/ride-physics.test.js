import { describe, expect, it } from 'vitest';
import {
  TrainerSimulator,
  advanceRiderSpeed,
  estimateSpeedKmhFromWatts,
} from '../src/core/simulator.js';

describe('Speed from watts, grade and rider weight', () => {
  it('keeps the flat-road estimate unchanged', () => {
    expect(estimateSpeedKmhFromWatts(200, 78, 0)).toBe(estimateSpeedKmhFromWatts(200, 78));
    expect(estimateSpeedKmhFromWatts(0, 78)).toBe(0);
  });

  it('is slower uphill and faster downhill', () => {
    const flat = estimateSpeedKmhFromWatts(200, 78, 0);
    const climb = estimateSpeedKmhFromWatts(200, 78, 8);
    expect(climb).toBeGreaterThan(8);
    expect(climb).toBeLessThan(12);
    expect(estimateSpeedKmhFromWatts(200, 78, -5)).toBeGreaterThan(flat + 10);
  });

  it('makes heavy riders slower uphill and faster when coasting downhill', () => {
    expect(estimateSpeedKmhFromWatts(250, 95, 8)).toBeLessThan(estimateSpeedKmhFromWatts(250, 60, 8));
    expect(estimateSpeedKmhFromWatts(0, 95, -6)).toBeGreaterThan(estimateSpeedKmhFromWatts(0, 60, -6));
  });

  it('coasts at a realistic, bounded speed on Kalfjällsvägen (-5.4 %)', () => {
    const v = estimateSpeedKmhFromWatts(0, 78, -5.4);
    expect(v).toBeGreaterThan(45);
    expect(v).toBeLessThan(65);
    expect(estimateSpeedKmhFromWatts(400, 120, -20)).toBeLessThanOrEqual(80);
  });
});

describe('Rider speed over time', () => {
  const settle = (from, opts, sec) => {
    let v = from;
    for (let i = 0; i < sec; i++) v = advanceRiderSpeed(v, { ...opts, dtSeconds: 1 });
    return v;
  };

  it('settles at the steady-state speed', () => {
    for (const gradePct of [-5, 0, 8]) {
      const want = estimateSpeedKmhFromWatts(220, 78, gradePct) / 3.6;
      expect(settle(3, { watts: 220, weightKg: 78, gradePct }, 240)).toBeCloseTo(want, 1);
    }
  });

  it('never jumps when watts or grade change abruptly', () => {
    let v = settle(0, { watts: 200, weightKg: 78, gradePct: 0 }, 120);
    for (const [watts, gradePct] of [[600, 0], [0, 0], [200, 12], [200, -10], [0, 13]]) {
      const next = advanceRiderSpeed(v, { watts, weightKg: 78, gradePct, dtSeconds: 1 });
      expect(Math.abs(next - v)).toBeLessThan(2.2); // m/s within one second
      v = next;
    }
  });

  it('gives the same result for one long step as for many short ones', () => {
    const opts = { watts: 250, weightKg: 78, gradePct: 4 };
    let v = 5;
    for (let i = 0; i < 60; i++) v = advanceRiderSpeed(v, { ...opts, dtSeconds: 1 / 60 });
    expect(advanceRiderSpeed(5, { ...opts, dtSeconds: 1 })).toBeCloseTo(v, 1);
  });

  it('starts from standstill, stops uphill without power and never rolls backwards', () => {
    expect(advanceRiderSpeed(0, { watts: 150, weightKg: 78, gradePct: 0, dtSeconds: 1 })).toBeGreaterThan(0.5);
    expect(settle(6, { watts: 0, weightKg: 78, gradePct: 6 }, 60)).toBe(0);
    expect(advanceRiderSpeed(NaN, { watts: NaN, weightKg: NaN, gradePct: NaN, dtSeconds: 1 })).toBe(0);
  });
});

describe('Simulator on a hilly road', () => {
  const ride = (grade) => {
    const sim = new TrainerSimulator({ ftpWatts: 200, jitterWatts: 0 });
    sim.setRoadGrade(grade);
    let out;
    for (let i = 0; i < 30; i++) out = sim.tick(1);
    return out;
  };

  it('pedals harder and slower uphill, and eases off on a descent', () => {
    expect(ride(9).powerWatts).toBeGreaterThan(ride(0).powerWatts);
    expect(ride(-6).powerWatts).toBeLessThan(ride(0).powerWatts);
    expect(ride(9).cadenceRpm).toBeLessThan(ride(0).cadenceRpm);
    expect(ride(13).powerWatts).toBeLessThanOrEqual(230);
  });

  it('goes back to ERG unaffected by the road', () => {
    const sim = new TrainerSimulator({ ftpWatts: 200, jitterWatts: 0 });
    sim.setRoadGrade(9);
    sim.setErgWatts(150);
    let out;
    for (let i = 0; i < 30; i++) out = sim.tick(1);
    expect(out.powerWatts).toBe(150);
    expect(out.targetWatts).toBe(150);
  });
});
