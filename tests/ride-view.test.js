import { describe, expect, it } from 'vitest';
import { RideNavigator } from '../src/core/nordmarken-route.js';
import { SmoothRider, pathPose } from '../src/core/ride-view.js';
import { WorldRide } from '../src/core/world-ride.js';
import { defaultGraphics, sanitizeWorldSettings } from '../src/core/world-settings.js';

describe('Smooth picture between 1 Hz samples', () => {
  it('keeps an even pace at 60 frames per second although data arrives once a second', () => {
    const ride = new WorldRide('r1');
    const view = new SmoothRider();
    const paces = [];
    for (let sec = 0; sec < 90; sec++) {
      ride.tick({ watts: sec < 60 ? 150 : 400, weightKg: 78 });
      for (let f = 0; f < 60; f++) {
        const before = view.odoM;
        view.step(1 / 60, { odoM: ride.nav.odoM, tickAgeSec: f / 60, running: true });
        paces.push((view.odoM - before) * 60);
      }
    }
    for (let i = 601; i < paces.length; i++) {
      expect(Math.abs(paces[i] - paces[i - 1]), `frame ${i}`).toBeLessThan(0.12);
    }
    expect(Math.abs(view.odoM - ride.nav.odoM)).toBeLessThan(12);
    expect(view.odoM).toBeLessThanOrEqual(ride.nav.odoM + 1);
  });

  it('stops when the ride is paused, and jumps straight to a new start', () => {
    const view = new SmoothRider();
    view.odoM = 500;
    view.speedMps = 9;
    for (let i = 0; i < 180; i++) view.step(1 / 60, { odoM: 505, tickAgeSec: 5, running: false });
    expect(view.speedMps).toBeLessThan(0.05);
    view.step(1 / 60, { odoM: 0, tickAgeSec: 0, running: false });
    expect(view.odoM).toBe(0);
  });

  it('turns the rider gradually through a junction instead of snapping', () => {
    const nav = new RideNavigator('r9');
    nav.advance(nav.leg.section.lengthM - 60);
    nav.chooseTurn(0);
    const start = nav.odoM;
    let prev = pathPose(nav, start);
    for (let d = 0.5; d < 120; d += 0.5) {
      const p = pathPose(nav, start + d);
      expect(p.tx * prev.tx + p.tz * prev.tz, `${d} m`).toBeGreaterThan(0.93);
      expect(Math.hypot(p.x - prev.x, p.z - prev.z)).toBeLessThan(1.5);
      prev = p;
    }
  });

  it('has a road to look at also behind the very first metre', () => {
    const nav = new RideNavigator('r7');
    const here = pathPose(nav, 0);
    const behind = pathPose(nav, -6);
    const back = (behind.x - here.x) * here.tx + (behind.z - here.z) * here.tz;
    expect(back).toBeLessThan(-4);
  });
});

describe('Graphics settings', () => {
  it('starts with 3D on for a graphics card and off without one', () => {
    expect(defaultGraphics('ANGLE (NVIDIA, NVIDIA GeForce GTX 1070 Direct3D11 vs_5_0)')).toEqual({ enabled: true, quality: 'high' });
    expect(defaultGraphics('ANGLE (AMD, AMD Radeon RX 6600 XT Direct3D11)')).toEqual({ enabled: true, quality: 'high' });
    expect(defaultGraphics('ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11)')).toEqual({ enabled: true, quality: 'low' });
    expect(defaultGraphics('ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11)')).toEqual({ enabled: true, quality: 'low' });
    for (const none of ['Google SwiftShader', 'Microsoft Basic Render Driver', 'llvmpipe (LLVM 15)', '', null]) {
      expect(defaultGraphics(none)).toEqual({ enabled: false, quality: 'low' });
    }
  });

  it('ignores damaged stored settings', () => {
    const fallback = { enabled: false, quality: 'low' };
    expect(sanitizeWorldSettings(null, fallback)).toEqual({ ...fallback, routeId: 'stortoppen-tur' });
    expect(sanitizeWorldSettings({ enabled: 'x', quality: 'ultra', routeId: 'nope' }, fallback)).toEqual({ ...fallback, routeId: 'stortoppen-tur' });
    expect(sanitizeWorldSettings({ enabled: true, quality: 'medium', routeId: 'r4' }, fallback)).toEqual({ enabled: true, quality: 'medium', routeId: 'r4' });
  });
});
