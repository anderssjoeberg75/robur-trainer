import { describe, it, expect } from 'vitest';
import {
  parseZwoWorkout,
  normalizeRoburPlannedWorkout,
  buildCustomWorkout,
  targetWattsAtBlockProgress,
} from '../src/core/workout-parser.js';

describe('Workout Parser, ZWO Hardening, Watt Units & Bounds (#6, #8, #9, #26)', () => {
  it('#6: distinguishes explicit watt fields from percentage fields at FTP 250 W', () => {
    const planWatts = normalizeRoburPlannedWorkout(
      {
        title: 'Watt-styrt pass',
        segments: [
          { label: 'Lugnt', duration_min: 10, target_watts: 150 },
          { repeat: 2, on_duration_sec: 120, on_watts: 170, off_duration_sec: 60, off_watts: 100 },
          { label: 'Procent 90', duration_min: 10, power_pct_ftp: 90 },
          { label: 'Fraktion 0.9', duration_min: 10, power_pct_ftp: 0.9 },
        ],
      },
      250
    );

    expect(targetWattsAtBlockProgress(planWatts.blocks[0], 0.5, 250)).toBe(150);
    expect(targetWattsAtBlockProgress(planWatts.blocks[1], 0.5, 250)).toBe(170);
    expect(targetWattsAtBlockProgress(planWatts.blocks[2], 0.5, 250)).toBe(100);
    expect(targetWattsAtBlockProgress(planWatts.blocks[5], 0.5, 250)).toBe(225);
    expect(targetWattsAtBlockProgress(planWatts.blocks[6], 0.5, 250)).toBe(225);
  });

  it('#8: enforces safe power, repeat, and block count bounds across ZWO and Custom Builder', () => {
    const extremeZwo = `
      <workout_file>
        <name>Extreme</name>
        <workout>
          <SteadyState Duration="60" Power="3" />
          <SteadyState Duration="60" Power="abc" />
        </workout>
      </workout_file>
    `;
    const parsed = parseZwoWorkout(extremeZwo);
    expect(parsed.blocks[0].powerStartPct).toBe(2.5);
    expect(parsed.warnings.join()).toMatch(/begränsades/);
    expect(() => parseZwoWorkout(extremeZwo.replace('"3"', '"95"'))).toThrow(/procent eller watt/); // #79
    expect(Number.isFinite(parsed.blocks[1].powerStartPct)).toBe(true);
    expect(parsed.blocks[1].powerStartPct).toBeGreaterThanOrEqual(0.2);

    expect(() =>
      parseZwoWorkout(
        '<workout_file><workout><IntervalsT Repeat="1000000" OnDuration="30" OffDuration="30" OnPower="1.0" OffPower="0.5"/></workout></workout_file>'
      )
    ).toThrow(/repetitioner/i);

    const customExtreme = buildCustomWorkout({
      title: 'Clamp Test',
      steps: [{ kind: 'steady', durationMin: 10, startPct: 9999 }],
    });
    expect(customExtreme.blocks[0].powerStartPct).toBe(2.5);
  });

  it('#9: parses prose intervals without turning total duration into 75-min rest or 44-min VO2max steady', () => {
    const sweetProse = normalizeRoburPlannedWorkout({
      title: 'Sweet Spot',
      duration_minutes: 75,
      description: '3x15 min sweet spot, totalt 75 min',
    });
    const restBlocks = sweetProse.blocks.filter((b) => b.type === 'interval_off');
    expect(restBlocks.length).toBe(2);
    expect(restBlocks[0].durationSec).toBeLessThanOrEqual(900);

    const primeQuoteVo2 = normalizeRoburPlannedWorkout({
      title: "5x4' VO2max",
      duration_minutes: 60,
      description: "Uppvärmning och 5x4' VO2max",
    });
    const workBlocks = primeQuoteVo2.blocks.filter((b) => b.type === 'interval_on');
    expect(workBlocks.length).toBe(5);
    expect(workBlocks[0].durationSec).toBe(240);

    const medRest = normalizeRoburPlannedWorkout({
      title: 'VO2 5x4',
      duration_minutes: 55,
      description: '5x4 min @ 112% FTP med 3 min lugnt mellan seten',
    });
    expect(medRest.blocks.filter((b) => b.type === 'interval_off')[0].durationSec).toBe(180);

    const rangePct = normalizeRoburPlannedWorkout({
      title: 'Tröskel',
      duration_minutes: 60,
      description: '3 x 10 min @ 88-92% FTP',
    });
    expect(
      Math.round(rangePct.blocks.filter((b) => b.type === 'interval_on')[0].powerStartPct * 100)
    ).toBe(90);

    const unparseableVo2 = normalizeRoburPlannedWorkout({
      title: 'VO2max Specialpass',
      duration_minutes: 60,
      description: 'Kör hårda ryck efter känsla i backen',
    });
    const steadyMain = unparseableVo2.blocks.find((b) => b.type === 'steady');
    expect(steadyMain.powerStartPct).toBeLessThanOrEqual(0.75);
    expect(unparseableVo2.warnings.length).toBeGreaterThan(0);
  });

  it('#26: rejects invalid ZWO files, strips XML comments, decodes entities, supports PowerOnLow/High, and warns on unknown tags', () => {
    expect(() => parseZwoWorkout('<html><body>Not a workout</body></html>')).toThrow(
      /inget giltigt träningspass/i
    );

    const zwo = `
      <workout_file>
        <name>Tempo &amp; Sprint &lt;Pro&gt;</name>
        <description>Pass &quot;A&quot; &apos;1&apos;</description>
        <workout>
          <!-- <SteadyState Duration="600" Power="0.99" /> -->
          <IntervalsT Repeat="2" OnDuration="60" OffDuration="60" PowerOnLow="1.10" PowerOnHigh="1.30" PowerOffLow="0.40" PowerOffHigh="0.40" />
          <MaxEffort Duration="30" />
        </workout>
      </workout_file>
    `;
    const wo = parseZwoWorkout(zwo);
    expect(wo.title).toBe('Tempo & Sprint <Pro>');
    expect(wo.description).toBe('Pass "A" \'1\'');
    expect(wo.blocks.length).toBe(4); // Commented block ignored!
    expect(wo.blocks[0].powerStartPct).toBeCloseTo(1.2, 2);
    expect(wo.blocks[1].powerStartPct).toBeCloseTo(0.4, 2);
    expect(wo.warnings.some((w) => w.includes('MaxEffort'))).toBe(true);
  });
});
