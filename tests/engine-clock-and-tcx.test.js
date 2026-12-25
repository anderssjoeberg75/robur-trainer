import { describe, it, expect } from 'vitest';
import { finalizeWorkout } from '../src/core/workout-parser.js';
import {
  WorkoutSessionEngine,
  computeWallClockTicks,
  classifyCockpitKeyAction,
} from '../src/core/session-engine.js';
import { exportSessionTcx } from '../src/core/workout-analytics.js';

describe('Session Engine, Wall-Clock Throttling, TCX Schema & Keyboard (#11, #13, #14, #21, #25, #28)', () => {
  it('#13: restores ERG target watts automatically after a freeRide block while respecting user manual mode', () => {
    const wo = finalizeWorkout({
      title: 'Free then Structured',
      rawBlocks: [
        { type: 'freeride', label: 'Fri', durationSec: 10, freeRide: true },
        { type: 'steady', label: '80% block', durationSec: 20, powerStartPct: 0.8 },
      ],
    });

    const engine = new WorkoutSessionEngine({ workout: wo, ftpWatts: 200 });
    engine.start();

    expect(engine.getState().effectiveMode).toBe('resistance');
    expect(engine.getTargetErgWatts()).toBeNull();

    // Advance past freeRide block into 80% block -> ERG must resume at 160 W!
    engine.skipToNextBlock();
    expect(engine.getState().effectiveMode).toBe('erg');
    expect(engine.getTargetErgWatts()).toBe(160);

    // If user explicitly chose resistance mode, it persists across structured blocks
    engine.setControlMode('resistance', 40);
    expect(engine.getState().effectiveMode).toBe('resistance');
    expect(engine.getTargetErgWatts()).toBeNull();
  });

  it('#14: setFtp updates target watts while idle, but protects active running session FTP', () => {
    const wo = finalizeWorkout({
      title: 'FTP Test',
      rawBlocks: [{ type: 'steady', label: '45%', durationSec: 60, powerStartPct: 0.45 }],
    });

    const engine = new WorkoutSessionEngine({ workout: wo, ftpWatts: 200 });
    expect(engine.getTargetErgWatts()).toBe(90);

    engine.setFtp(300);
    expect(engine.getTargetErgWatts()).toBe(135);

    engine.start();
    engine.setFtp(400); // Ignored while running!
    expect(engine.ftpWatts).toBe(300);
    expect(engine.getTargetErgWatts()).toBe(135);
  });

  it('#28: computes missed wall-clock ticks up to 5s and auto-pauses on long sleep gaps', () => {
    const normal = computeWallClockTicks(1000, 4250, 5);
    expect(normal.ticks).toBe(3);
    expect(normal.autoPause).toBe(false);
    expect(normal.advanceMs).toBe(3000);

    const sleepGap = computeWallClockTicks(1000, 15000, 5);
    expect(sleepGap.ticks).toBe(0);
    expect(sleepGap.autoPause).toBe(true);
  });

  it('#21: exports TCX using real wall-clock timestamps, splits <Track> across pauses, and places <Notes> after </Lap>', () => {
    const samples = [
      {
        elapsedSec: 1,
        timestampIso: '2026-12-24T08:00:01.000Z',
        powerWatts: 180,
        heartRateBpm: 140,
        cadenceRpm: 88,
        speedKmh: 30,
        distanceMeters: 8.3,
      },
      // Skipped a 20-min block (elapsedSec jumped to 1201, but wall-clock is 1s later -> NO 20-min hole!)
      {
        elapsedSec: 1201,
        timestampIso: '2026-12-24T08:00:02.000Z',
        powerWatts: 200,
        heartRateBpm: 145,
        cadenceRpm: 90,
        speedKmh: 32,
        distanceMeters: 17.2,
      },
      // 60-second pause gap -> must split into a second <Track>!
      {
        elapsedSec: 1202,
        timestampIso: '2026-12-24T08:01:02.000Z',
        powerWatts: 205,
        heartRateBpm: 148,
        cadenceRpm: 90,
        speedKmh: 33,
        distanceMeters: 26.4,
      },
    ];

    const tcx = exportSessionTcx({
      summary: {
        durationSec: 3,
        distanceMeters: 26,
        caloriesKcal: 5,
        avgHrBpm: 144,
        maxHrBpm: 148,
      },
      samples,
      workoutTitle: 'Clean\x07 Ride',
      startedAtIso: '2026-12-24T08:00:00.000Z',
    });

    expect(tcx).not.toContain('\x07');
    expect(tcx).toContain('<Time>2026-12-24T08:00:02.000Z</Time>');
    expect(tcx).not.toContain('08:20:01'); // No fake 20-min hole!
    expect((tcx.match(/<Track>/g) || []).length).toBe(2); // Split on 60s pause!
    expect(tcx.indexOf('</Lap>')).toBeLessThan(tcx.indexOf('<Notes>')); // Garmin XSD order!
  });

  it('#25: handles Escape in text inputs, Space after range slider drag, modal blocking, and key repeat', () => {
    expect(
      classifyCockpitKeyAction({
        key: 'Escape',
        code: 'Escape',
        activeTag: 'INPUT',
        activeInputType: 'text',
        hasOpenModal: true,
        isCockpitActive: false,
      })
    ).toBe('close_modals');

    expect(
      classifyCockpitKeyAction({
        key: ' ',
        code: 'Space',
        repeat: false,
        activeTag: 'INPUT',
        activeInputType: 'range',
        hasOpenModal: false,
        isCockpitActive: true,
      })
    ).toBe('toggle_pause');

    expect(
      classifyCockpitKeyAction({
        key: ' ',
        code: 'Space',
        repeat: true,
        activeTag: 'BODY',
        hasOpenModal: false,
        isCockpitActive: true,
      })
    ).toBe('swallow');

    expect(
      classifyCockpitKeyAction({
        key: ' ',
        code: 'Space',
        repeat: false,
        activeTag: 'BODY',
        hasOpenModal: true,
        isCockpitActive: true,
      })
    ).toBeNull();
  });

  it('#7, #11 & #12: tracks rideSource, skipToNextBlock completion state, finalized guard, and static restoreFromCheckpoint', () => {
    const wo = finalizeWorkout({
      title: 'Two Blocks',
      rawBlocks: [
        { type: 'steady', label: 'B1', durationSec: 10, powerStartPct: 0.5 },
        { type: 'steady', label: 'B2', durationSec: 10, powerStartPct: 0.7 },
      ],
    });
    const engine = new WorkoutSessionEngine({ workout: wo, ftpWatts: 220 });
    expect(engine.isFinalized()).toBe(false);
    engine.start({ rideSource: 'simulator' });
    expect(engine.getState().rideSource).toBe('simulator');

    engine.recordTick({ powerWatts: 110 });
    const cp = engine.toCheckpoint();
    const restored = WorkoutSessionEngine.restoreFromCheckpoint(cp);
    expect(restored.getState().status).toBe('paused');
    expect(restored.getState().rideSource).toBe('simulator');
    expect(restored.getSamples().length).toBe(1);

    expect(engine.skipToNextBlock().currentBlockIndex).toBe(1);
    expect(engine.skipToNextBlock().status).toBe('completed');
    engine.markFinalized();
    expect(engine.isFinalized()).toBe(true);
  });
});
