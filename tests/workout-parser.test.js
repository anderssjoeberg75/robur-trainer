import { describe, it, expect } from 'vitest';
import {
  parseZwoWorkout,
  normalizeRoburPlannedWorkout,
  classifyPowerZone,
  targetWattsAtBlockProgress,
} from '../src/core/workout-parser.js';

describe('Workout Parser (.zwo + RoburformaAI Planned Sessions)', () => {
  it('classifies cycling power zones accurately from % FTP', () => {
    expect(classifyPowerZone(0.50).id).toBe('RECOVERY');
    expect(classifyPowerZone(0.68).id).toBe('ENDURANCE');
    expect(classifyPowerZone(0.82).id).toBe('TEMPO');
    expect(classifyPowerZone(0.90).id).toBe('SWEET_SPOT');
    expect(classifyPowerZone(1.00).id).toBe('THRESHOLD');
    expect(classifyPowerZone(1.15).id).toBe('VO2MAX');
    expect(classifyPowerZone(1.35).id).toBe('ANAEROBIC');
  });

  it('parses Zwift .zwo XML with Warmup, IntervalsT, SteadyState, and Cooldown', () => {
    const zwo = `
      <workout_file>
        <name>Robur Sweet Spot 3x10</name>
        <description>3x10 min @ 90% FTP med 3 min återhämtning.</description>
        <workout>
          <Warmup Duration="600" PowerLow="0.45" PowerHigh="0.75" />
          <IntervalsT Repeat="3" OnDuration="600" OffDuration="180" OnPower="0.90" OffPower="0.55" />
          <Cooldown Duration="300" PowerLow="0.65" PowerHigh="0.45" />
        </workout>
      </workout_file>
    `;
    const workout = parseZwoWorkout(zwo);
    expect(workout.title).toBe('Robur Sweet Spot 3x10');
    // 1 warmup + 3*(on+off)=6 + 1 cooldown = 8 blocks
    expect(workout.blocks.length).toBe(8);
    expect(workout.totalDurationSec).toBe(600 + 3 * (600 + 180) + 300);
    expect(workout.blocks[0].isRamp).toBe(true);
    expect(targetWattsAtBlockProgress(workout.blocks[0], 0.5, 200)).toBe(120); // 60% of 200W
    expect(targetWattsAtBlockProgress(workout.blocks[1], 0.5, 200)).toBe(180); // 90% of 200W
    expect(workout.estimatedTss).toBeGreaterThan(45);
  });

  it('normalizes RoburformaAI planned sessions with structured segments', () => {
    const planItem = {
      id: 'plan-101',
      date: '2026-12-24',
      title: 'Tröskelintervaller 4x8 min',
      sport: 'cycling',
      why: 'Bygger laktattröskel utan alltför hög återhämtningskostnad.',
      segments: [
        { label: 'Uppvärmning', duration_min: 10, power_pct_ftp_low: 50, power_pct_ftp_high: 75 },
        { repeat: 4, on_duration_sec: 480, on_power_pct_ftp: 98, off_duration_sec: 180, off_power_pct_ftp: 55 },
        { label: 'Nedvarvning', duration_min: 8, power_pct_ftp: 50 },
      ],
    };
    const workout = normalizeRoburPlannedWorkout(planItem);
    expect(workout.source).toBe('roburformaai');
    expect(workout.scheduledDate).toBe('2026-12-24');
    expect(workout.blocks.length).toBe(1 + 8 + 1);
    expect(workout.totalDurationSec).toBe(600 + 4 * 660 + 480);
  });

  it('synthesizes playable interval blocks when RoburformaAI session describes intervals in prose', () => {
    const planItem = {
      id: 'plan-102',
      date: '2026-12-25',
      name: 'VO2max 5x4 min',
      activity_type: 'indoor_cycling',
      duration_minutes: 55,
      description: 'Uppvärmning följt av 5x4 min @ 112% FTP med 3 min lugnt mellan seten.',
    };
    const workout = normalizeRoburPlannedWorkout(planItem);
    expect(workout.totalDurationSec).toBe(55 * 60);
    const vo2Blocks = workout.blocks.filter((b) => Math.round(b.powerStartPct * 100) === 112);
    expect(vo2Blocks.length).toBe(5);
    expect(vo2Blocks[0].durationSec).toBe(240);
  });
});
