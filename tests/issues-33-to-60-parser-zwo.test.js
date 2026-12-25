import { describe, it, expect, vi } from 'vitest';
import {
  normalizeRoburPlannedWorkout,
  parseZwoWorkout,
} from '../src/core/workout-parser.js';
import {
  RoburFormaClient,
  generatePostWorkoutCoaching,
} from '../src/core/robur-api-client.js';

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('Prose Workout Parser, ZWO Linear Parser & Resilient Robur Sync (#48, #49, #55, #56)', () => {
  it('#48: parses all tricky Swedish/English prose workouts accurately without confusing HR%, meters, or rest %', () => {
    // 1. HR% ("90-95% av maxpuls") must NOT become 92.5% FTP -> VO2max text fallback (~1.15)
    const hrVo2 = normalizeRoburPlannedWorkout({
      title: 'VO2max',
      duration_minutes: 60,
      description: '4x4 min @ 90-95% av maxpuls, 3 min vila',
    });
    const hrOn = hrVo2.blocks.filter((b) => b.type === 'interval_on');
    expect(hrOn.length).toBe(4);
    expect(hrOn[0].powerStartPct).toBeGreaterThanOrEqual(1.1);

    // 2. Rest % before work % ("6x3 min, vila 2 min på 50%, arbete 115%") -> 115%, NOT 50%
    const restFirst = normalizeRoburPlannedWorkout({
      title: 'VO2-intervaller',
      duration_minutes: 60,
      description: '6x3 min, vila 2 min på 50%, arbete 115%',
    });
    expect(restFirst.blocks.find((b) => b.type === 'interval_on').powerStartPct).toBeCloseTo(
      1.15,
      2
    );

    // 3. Warmup % before interval % ("Uppvärmning 15 min på 60%. 5x4 min på 115%") -> 115%, NOT 60%
    const warmFirst = normalizeRoburPlannedWorkout({
      title: 'VO2',
      duration_minutes: 60,
      description: 'Uppvärmning 15 min på 60%. 5x4 min på 115%',
    });
    expect(warmFirst.blocks.find((b) => b.type === 'interval_on').powerStartPct).toBeCloseTo(
      1.15,
      2
    );

    // 4. "5x400 m backe" -> 'm' is meters, NOT 400 minutes! Total duration stays ~60 min
    const hillMeters = normalizeRoburPlannedWorkout({
      title: 'Backe',
      duration_minutes: 60,
      description: '5x400 m backe med full insats',
    });
    expect(hillMeters.totalDurationSec).toBeLessThanOrEqual(60 * 60 * 1.2);

    // 5. "3x90 min" on a 60-min planned session -> rejected as impossible, falls back to safe Z2 <= 72 min with warning
    const impossible = normalizeRoburPlannedWorkout({
      title: 'Felaktig plan',
      duration_minutes: 60,
      description: '3x90 min @ 90%',
    });
    expect(impossible.totalDurationSec).toBeLessThanOrEqual(60 * 60 * 1.2);
    expect(impossible.warnings.length).toBeGreaterThan(0);

    // 6. "2.5x10 min" -> decimal before 'x' must NOT become 5x10 min
    const decPrefix = normalizeRoburPlannedWorkout({
      title: 'Faktor 2.5x10 min',
      duration_minutes: 45,
      description: '2.5x10 min tempo',
    });
    expect(decPrefix.blocks.filter((b) => b.type === 'interval_on').length).toBe(0);

    // 7. Decimal comma "5x1,5 min @120%" and range "4x3-4 min @115%"
    const decComma = normalizeRoburPlannedWorkout({
      title: 'Korta VO2',
      duration_minutes: 45,
      description: '5x1,5 min @120%, 2 min vila',
    });
    const dcOn = decComma.blocks.filter((b) => b.type === 'interval_on');
    expect(dcOn.length).toBe(5);
    expect(dcOn[0].durationSec).toBe(90);
    expect(dcOn[0].powerStartPct).toBeCloseTo(1.2, 2);

    const rangeDur = normalizeRoburPlannedWorkout({
      title: 'VO2-spann',
      duration_minutes: 50,
      description: '4x3-4 min @115%, 3 min vila',
    });
    const rdOn = rangeDur.blocks.filter((b) => b.type === 'interval_on');
    expect(rdOn.length).toBe(4);
    expect(rdOn[0].durationSec).toBe(210); // 3.5 min

    // 8. String duration "45 min" -> 45 min (2700s), NOT 3 min!
    const strDur = normalizeRoburPlannedWorkout({
      title: 'Distans',
      duration: '45 min',
      description: 'Lugn Z2',
    });
    expect(strDur.totalDurationSec).toBe(2700);
  });

  it('#55: parses standard ZWO with zero false warnings, handles invalid codepoints, and parses 80k unclosed tags in <500ms', () => {
    const cleanZwo = `<workout_file>
      <author>Anders</author>
      <name>Test &#99999999; Pass</name>
      <description>Vanligt Zwift-pass</description>
      <sportType>bike</sportType>
      <workout>
        <Warmup Duration="300" PowerLow="0.50" PowerHigh="0.75" />
        <SteadyState Duration="600" Power="0.88" />
        <Cooldown Duration="300" PowerLow="0.65" PowerHigh="0.45" />
      </workout>
    </workout_file>`;

    const parsedClean = parseZwoWorkout(cleanZwo);
    expect(parsedClean.warnings).toEqual([]);
    expect(parsedClean.title).toContain('\uFFFD');
    expect(parsedClean.blocks.length).toBe(3);

    const withUnknown = `<workout_file>
      <name>Med okänt block</name>
      <workout>
        <UnknownCustomBlock Duration="120" />
        <SteadyState Duration="300" Power="0.75" />
      </workout>
    </workout_file>`;
    expect(parseZwoWorkout(withUnknown).warnings.length).toBe(1);

    // Pathological 80,000 unclosed tags & comments must finish in < 500 ms (O(n) linear scan)
    const adversarial =
      '<!-- '.repeat(20_000) +
      '-->' +
      `<workout_file><name>Fast</name><workout><SteadyState Duration="300" Power="0.7"/>${'<broken attr="1" '.repeat(
        80_000
      )}</workout></workout_file>`;
    const t0 = performance.now();
    const advParsed = parseZwoWorkout(adversarial);
    const elapsedMs = performance.now() - t0;
    expect(advParsed.blocks.length).toBe(1);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('#49 & #56: isolates malformed planned workouts, keeps cycling sessions with strength/mobility words in title, and avoids premature sync claim in coaching', async () => {
    const mockFetch = vi.fn(async (url) => {
      if (url.endsWith('/profile')) return jsonRes({ profile: { cycling_ftp: 250 } });
      if (url.endsWith('/heart-rate-zones')) return jsonRes({});
      if (url.includes('/training-plan')) {
        return jsonRes({
          sessions: [
            {
              id: 'bad-1',
              sport: 'cycling',
              title: 'Trasigt 120x',
              segments: [{ repeat: 120, on_duration_sec: 30, off_duration_sec: 30 }],
            },
            {
              id: 'bad-2',
              sport: 'cycling',
              title: 'Null-segment',
              segments: [null],
            },
            {
              id: 'ok-1',
              sport: 'cycling',
              title: 'Styrkeuthållighet 4x6 min låg kadens',
              duration_minutes: 60,
              description: '4x6 min @ 88%',
            },
            {
              id: 'ok-2',
              sport: 'cycling',
              title: 'Rörlighet i benen, lugn cykel',
              duration_minutes: 45,
              description: 'Lugn Z1/Z2',
            },
          ],
        });
      }
      return jsonRes({ days: [{ hrv: 64, body_battery: 80 }] });
    });

    const client = new RoburFormaClient({ apiKey: 'hck_test', fetchFn: mockFetch });
    const bundle = await client.syncAthleteAndWorkouts();

    expect(bundle.plannedWorkouts.map((w) => w.title)).toEqual([
      'Styrkeuthållighet 4x6 min låg kadens',
      'Rörlighet i benen, lugn cykel',
    ]);
    expect(bundle.skippedWorkouts.length).toBe(2);

    const coaching = generatePostWorkoutCoaching({
      summary: {
        intensityFactor: 0.85,
        tss: 70,
        normalizedPowerWatts: 210,
        avgPowerWatts: 200,
        blockSplits: [],
      },
      readiness: { hrv: 64, body_battery: 80, bodyBattery: 80 },
    });
    expect(coaching.insights.join(' ')).not.toMatch(/Passet är synkat/i);
  });
});
