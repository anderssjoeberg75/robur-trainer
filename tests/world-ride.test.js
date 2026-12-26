import { describe, expect, it } from 'vitest';
import { classifyCockpitKeyAction } from '../src/core/session-engine.js';
import { estimateSpeedKmhFromWatts } from '../src/core/simulator.js';
import { WorldRide } from '../src/core/world-ride.js';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';

const run = (ride, sec, watts = 250) => {
  let out;
  for (let i = 0; i < sec; i++) out = ride.tick({ watts, weightKg: 78 });
  return out;
};

describe('Riding through the 3D world second by second', () => {
  it('moves the rider by exactly the speed it reports', () => {
    const ride = new WorldRide('r1');
    let metres = 0;
    for (let i = 0; i < 300; i++) metres += ride.tick({ watts: 200, weightKg: 78 }).speedKmh / 3.6;
    expect(ride.nav.odoM).toBeCloseTo(metres, 3);
    expect(metres).toBeGreaterThan(2000);
  });

  it('climbs Stortoppen slowly and rolls down Kalfjällsvägen without pedalling', () => {
    const ride = new WorldRide('stortoppen-tur');
    expect(run(ride, 120).speedKmh).toBeLessThan(14);
    ride.nav.advance(13800 + 3000 - ride.nav.odoM);
    expect(ride.nav.leg.section.roadId).toBe('r6');
    expect(run(ride, 60, 0).speedKmh).toBeGreaterThan(35);
  });

  it('gives the trainer a grade that follows the road but never jumps', () => {
    const ride = new WorldRide('kungsetappen');
    let prev = ride.trainerGradePct;
    let biggest = 0;
    let off = 0;
    for (let i = 0; i < 5000; i++) {
      ride.tick({ watts: 260, weightKg: 78 });
      biggest = Math.max(biggest, Math.abs(ride.trainerGradePct - prev));
      prev = ride.trainerGradePct;
      off += Math.abs(ride.trainerGradePct - ride.nav.position.gradePct) / 5000;
    }
    expect(off).toBeLessThan(0.1); // On average it is the grade under the wheels
    expect(biggest).toBeGreaterThan(0);
    expect(biggest).toBeLessThan(1.001);
  });

  it('gets going from a standstill on the steep start of Stortoppen, also with few watts', () => {
    for (const watts of [60, 100, 180, 300]) {
      const ride = new WorldRide('stortoppen-tur');
      const first = ride.tick({ watts, weightKg: 78 }).speedKmh;
      expect(first).toBeGreaterThan(0.2);
      expect(first).toBeLessThan(5); // No explosive start either
      const later = run(ride, 40, watts).speedKmh;
      const steady = estimateSpeedKmhFromWatts(watts, 78, ride.nav.position.gradePct);
      expect(Math.abs(later - steady), `${watts} W`).toBeLessThan(0.8);
    }
  });

  it('stands still after a restart on a new route', () => {
    const ride = new WorldRide('r1');
    run(ride, 30);
    ride.restart('r4');
    expect(ride.speedMps).toBe(0);
    expect(ride.nav.odoM).toBe(0);
    expect(ride.nav.presetId).toBe('r4');
  });
});

describe('Rider posture', () => {
  it('stands up above 8 % and sits down again when it eases, without flickering', () => {
    const ride = new WorldRide('r1');
    const at = (gradePct, cadenceRpm = 70) => ride.standsUp({ gradePct, cadenceRpm });
    expect(at(6)).toBe(false);
    expect(at(8.4)).toBe(true);
    expect(at(7.6)).toBe(true);
    expect(at(6.5)).toBe(false);
    expect(at(7.6)).toBe(false);
    expect(at(10, 0)).toBe(false); // Not pedalling
  });
});

describe('KICKR follows the road grade', () => {
  const connected = (protocol) => {
    const mgr = new BleHardwareManager({ bluetooth: null });
    const writes = [];
    mgr.trainerProtocol = protocol;
    mgr.controlChar = { writeValueWithResponse: async (f) => void writes.push([...f]) };
    return { mgr, writes };
  };
  const grade = (f) => new DataView(new Uint8Array(f).buffer).getInt16(3, true) / 100;

  it('sends climbs and descents as FTMS simulation (0x11)', async () => {
    const { mgr, writes } = connected('FTMS');
    await mgr.setRoadGradePercent(8.14);
    await mgr.setRoadGradePercent(-5.4);
    expect(writes.map((f) => f[0])).toEqual([0x11, 0x11]);
    expect(writes.map(grade)).toEqual([8.1, -5.4]);
  });

  it('does not repeat an unchanged grade, but resends after ERG, manual load and pause', async () => {
    const { mgr, writes } = connected('FTMS');
    await mgr.setRoadGradePercent(6);
    await mgr.setRoadGradePercent(6.02);
    expect(writes).toHaveLength(1);
    await mgr.setErgTargetWatts(200);
    await mgr.setRoadGradePercent(6);
    await mgr.setManualResistancePercent(25);
    await mgr.setRoadGradePercent(6);
    await mgr.releaseLoad();
    await mgr.setRoadGradePercent(6);
    expect(writes.map((f) => f[0])).toEqual([0x11, 0x05, 0x11, 0x11, 0x11, 0x11, 0x11]);
    expect(grade(writes.at(-1))).toBe(6);
  });

  it('restores the same manual load and ERG target after riding on the road', async () => {
    const { mgr, writes } = connected('FTMS');
    await mgr.setManualResistancePercent(25);
    await mgr.setRoadGradePercent(9);
    await mgr.setManualResistancePercent(25);
    expect(writes).toHaveLength(3);
    await mgr.setErgTargetWatts(180);
    await mgr.setRoadGradePercent(9);
    await mgr.setErgTargetWatts(180);
    expect(writes.at(-1)[0]).toBe(0x05);
  });

  it('approximates the grade with resistance steps on an older KICKR', async () => {
    const { mgr, writes } = connected('WAHOO_CPS');
    await mgr.setRoadGradePercent(0);
    await mgr.setRoadGradePercent(10);
    expect(writes.map((f) => f[0])).toEqual([0x41, 0x41]);
    expect(writes[1][1]).toBeGreaterThan(writes[0][1]);
  });

  it('stays silent on a read-only power meter', async () => {
    const { mgr, writes } = connected('CPS_READONLY');
    await mgr.setRoadGradePercent(8);
    expect(writes).toHaveLength(0);
  });
});

describe('Choosing the way with the keyboard', () => {
  const key = (k, extra = {}) => classifyCockpitKeyAction({ key: k, isCockpitActive: true, ...extra });
  it('uses left and right arrows, but not while a slider or list has focus', () => {
    expect(key('ArrowLeft')).toBe('turn_left');
    expect(key('ArrowRight')).toBe('turn_right');
    expect(key('ArrowRight', { activeTag: 'INPUT', activeInputType: 'range' })).toBe(null);
    expect(key('ArrowRight', { activeTag: 'SELECT' })).toBe(null);
    expect(key('ArrowRight', { hasOpenModal: true })).toBe(null);
  });
});
