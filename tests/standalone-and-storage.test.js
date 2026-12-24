import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  buildCustomWorkout,
  computeLocalHrZones,
  BUILT_IN_WORKOUTS,
} from '../src/core/workout-parser.js';
import { AppStorage } from '../src/main/storage.js';

describe('Standalone Mode (Local HR Zones, Custom Workout Builder & Encrypted Strava Storage)', () => {
  it('computes 5 local Karvonen heart rate zones from maxHr and restingHr without RoburformaAI', () => {
    const zones = computeLocalHrZones(190, 50);
    expect(zones.length).toBe(5);
    expect(zones[0].zone).toBe(1);
    expect(zones[0].min_bpm).toBe(120); // 50 + 140 * 0.50
    expect(zones[4].max_bpm).toBe(190);
  });

  it('builds a custom structured workout from standalone user steps (warmup, repeated intervals, cooldown)', () => {
    const workout = buildCustomWorkout({
      title: 'Mina 4x5 Tröskel',
      description: 'Eget fristående pass för KICKR',
      steps: [
        { kind: 'warmup', durationMin: 10, startPct: 50, endPct: 75 },
        { kind: 'intervals', repeat: 4, onDurationSec: 300, onPct: 100, offDurationSec: 120, offPct: 55 },
        { kind: 'cooldown', durationMin: 5, startPct: 65, endPct: 45 },
      ],
    });

    expect(workout.source).toBe('custom');
    expect(workout.title).toBe('Mina 4x5 Tröskel');
    expect(workout.blocks.length).toBe(1 + 8 + 1);
    expect(workout.totalDurationSec).toBe(600 + 4 * 420 + 300);
    expect(workout.primaryZoneId).toBe('THRESHOLD');
  });

  it('ships an expanded built-in standalone workout catalog (>= 10 workouts across zones)', () => {
    expect(BUILT_IN_WORKOUTS.length).toBeGreaterThanOrEqual(10);
    const zones = new Set(BUILT_IN_WORKOUTS.map((w) => w.primaryZoneId));
    expect(zones.has('RECOVERY')).toBe(true);
    expect(zones.has('ENDURANCE')).toBe(true);
    expect(zones.has('SWEET_SPOT')).toBe(true);
    expect(zones.has('THRESHOLD')).toBe(true);
    expect(zones.has('VO2MAX')).toBe(true);
    expect(zones.has('ANAEROBIC')).toBe(true);
  });

  it('persists custom standalone workouts and encrypts Strava OAuth tokens via DPAPI cipher', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-standalone-test-'));
    const store = new AppStorage({
      baseDir: tmpDir,
      cipher: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(`dpapi:${s}`, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^dpapi:/, ''),
      },
    });

    // Save Strava credentials without touching RoburformaAI key
    store.saveStravaAuth({
      clientId: '998877',
      clientSecret: 'strava_super_secret',
      accessToken: 'strava_acc_tok',
      refreshToken: 'strava_ref_tok',
      expiresAt: 1890000000,
      athleteName: 'Anders Sjöberg',
    });

    const loadedStrava = store.loadStravaAuth();
    expect(loadedStrava.clientId).toBe('998877');
    expect(loadedStrava.clientSecret).toBe('strava_super_secret');
    expect(loadedStrava.accessToken).toBe('strava_acc_tok');
    expect(loadedStrava.refreshToken).toBe('strava_ref_tok');
    expect(loadedStrava.athleteName).toBe('Anders Sjöberg');

    const rawDisk = fs.readFileSync(path.join(tmpDir, 'strava-auth.json'), 'utf8');
    expect(rawDisk).not.toContain('strava_super_secret');
    expect(rawDisk).not.toContain('strava_acc_tok');
    expect(rawDisk).not.toContain('strava_ref_tok');

    // Save and delete custom standalone workouts
    const custom = buildCustomWorkout({
      id: 'cust-1',
      title: 'Eget Sprintpass',
      steps: [{ kind: 'steady', durationMin: 30, startPct: 70 }],
    });
    store.saveCustomWorkout(custom);
    expect(store.loadCustomWorkouts().length).toBe(1);
    expect(store.loadCustomWorkouts()[0].title).toBe('Eget Sprintpass');

    store.deleteCustomWorkout('cust-1');
    expect(store.loadCustomWorkouts().length).toBe(0);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
