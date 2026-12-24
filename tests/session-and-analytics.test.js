import { describe, it, expect } from 'vitest';
import { parseZwoWorkout } from '../src/core/workout-parser.js';
import { WorkoutSessionEngine } from '../src/core/session-engine.js';
import {
  analyzeCompletedSession,
  formatRoburActivityPayload,
  exportSessionTcx,
} from '../src/core/workout-analytics.js';

describe('WorkoutSessionEngine & Post-Workout Analytics', () => {
  const sampleZwo = `
    <workout_file>
      <name>Quick Interval Test</name>
      <workout>
        <SteadyState Duration="30" Power="0.60" />
        <SteadyState Duration="30" Power="1.00" />
      </workout>
    </workout_file>
  `;

  it('tracks active block, applies ERG bias %, supports mode switch, and completes cleanly', () => {
    const workout = parseZwoWorkout(sampleZwo);
    const engine = new WorkoutSessionEngine({ workout, ftpWatts: 200 });
    engine.start();

    expect(engine.getTargetErgWatts()).toBe(120); // 60% of 200W
    engine.adjustIntensityBias(10); // 110% bias -> 132W
    expect(engine.getTargetErgWatts()).toBe(132);

    for (let t = 0; t < 30; t++) {
      engine.recordTick({ powerWatts: 132, heartRateBpm: 135, cadenceRpm: 88, speedKmh: 30 });
    }

    // Should now be in block index 1 (1.00 * 200W * 1.10 = 220W)
    expect(engine.getState().currentBlockIndex).toBe(1);
    expect(engine.getTargetErgWatts()).toBe(220);

    // Switch to manual resistance mode mid-ride
    engine.setControlMode('resistance', 45);
    expect(engine.getState().controlMode).toBe('resistance');
    expect(engine.getState().manualResistancePct).toBe(45);

    for (let t = 0; t < 30; t++) {
      engine.recordTick({ powerWatts: 210, heartRateBpm: 162, cadenceRpm: 92, speedKmh: 35 });
    }

    expect(engine.getState().status).toBe('completed');
    expect(engine.getSamples().length).toBe(60);
  });

  it('computes Normalized Power, IF, TSS, HR zones, aerobic decoupling, Robur payload, and .tcx XML', () => {
    const workout = parseZwoWorkout(sampleZwo);
    const samples = [];
    for (let s = 0; s < 120; s++) {
      const secondHalf = s >= 60;
      samples.push({
        elapsedSec: s + 1,
        blockIndex: secondHalf ? 1 : 0,
        targetWatts: 200,
        powerWatts: 200,
        // Simulate 5% HR drift in second half at identical 200W
        heartRateBpm: secondHalf ? 158 : 150,
        cadenceRpm: 90,
        speedKmh: 34.0,
        distanceMeters: (s + 1) * (34.0 / 3.6),
      });
    }

    const hrZones = [
      { zone: 1, min_bpm: 90, max_bpm: 120, name: 'Z1' },
      { zone: 2, min_bpm: 121, max_bpm: 140, name: 'Z2' },
      { zone: 3, min_bpm: 141, max_bpm: 155, name: 'Z3' },
      { zone: 4, min_bpm: 156, max_bpm: 170, name: 'Z4' },
      { zone: 5, min_bpm: 171, max_bpm: 190, name: 'Z5' },
    ];

    const summary = analyzeCompletedSession({
      samples,
      workout,
      ftpWatts: 200,
      hrZones,
    });

    expect(summary.avgPowerWatts).toBe(200);
    expect(summary.normalizedPowerWatts).toBe(200);
    expect(summary.intensityFactor).toBeCloseTo(1.0, 2);
    expect(summary.avgHrBpm).toBe(154);
    expect(summary.maxHrBpm).toBe(158);
    expect(summary.hrZoneSeconds[2]).toBe(60); // Z3: 150 bpm
    expect(summary.hrZoneSeconds[3]).toBe(60); // Z4: 158 bpm
    expect(summary.aerobicDecouplingPct).toBeGreaterThan(4.5);

    const payload = formatRoburActivityPayload({
      summary,
      workoutTitle: 'Quick Interval Test',
      rpe: 7,
      userComment: 'Kändes bra på KICKR!',
      date: '2026-12-24',
    });

    expect(payload.strict.activity_type).toBe('indoor_cycling');
    expect(payload.strict.rpe).toBe(7);
    expect(payload.strict.notes).toContain('Quick Interval Test');
    expect(payload.strict.notes).toContain('NP 200 W');
    expect(payload.strict.notes).toContain('154 bpm');

    const tcx = exportSessionTcx({
      summary,
      samples,
      workoutTitle: 'Quick Interval Test',
      startedAtIso: '2026-12-24T07:00:00.000Z',
    });
    expect(tcx).toContain('<TrainingCenterDatabase');
    expect(tcx).toContain('<Watts>200</Watts>');
    expect(tcx).toContain('<Value>158</Value>');
  });
});
