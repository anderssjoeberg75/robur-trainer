import { describe, it, expect, vi } from 'vitest';
import {
  RoburFormaClient,
  generatePostWorkoutCoaching,
} from '../src/core/robur-api-client.js';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('RoburFormaClient (/api/v1/external/...)', () => {
  it('normalizes Bearer hck_... header and checks API key status & write scope', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      jsonResponse({
        valid: true,
        scopes: ['read', 'write'],
        expires_at: '2027-03-01T00:00:00Z',
      })
    );

    const client = new RoburFormaClient({
      apiKey: 'Bearer hck_test_12345',
      fetchFn: mockFetch,
    });

    const status = await client.checkStatus();
    expect(status.valid).toBe(true);
    expect(status.hasWriteScope).toBe(true);

    const [calledUrl, opts] = mockFetch.mock.calls[0];
    expect(calledUrl).toBe('https://app.roburformaai.app/api/v1/external/status');
    expect(opts.headers.Authorization).toBe('Bearer hck_test_12345');
  });

  it('syncs athlete profile (FTP/weight), HR zones, readiness summary, and cycling workouts from training-plan', async () => {
    const mockFetch = vi.fn(async (url) => {
      if (url.endsWith('/profile')) {
        return jsonResponse({
          profile: { cycling_ftp: 235, weight_kg: 76.5, primary_goal: 'Vätternrundan Sub 8' },
        });
      }
      if (url.endsWith('/heart-rate-zones')) {
        return jsonResponse({
          max_hr: 188,
          resting_hr: 50,
          zones: [
            { zone: 1, min_bpm: 100, max_bpm: 125 },
            { zone: 2, min_bpm: 126, max_bpm: 145 },
            { zone: 3, min_bpm: 146, max_bpm: 160 },
            { zone: 4, min_bpm: 161, max_bpm: 174 },
            { zone: 5, min_bpm: 175, max_bpm: 188 },
          ],
        });
      }
      if (url.includes('/training-plan')) {
        return jsonResponse({
          sessions: [
            {
              id: 'sess-1',
              date: '2026-12-24',
              sport: 'cycling',
              title: 'Sweet Spot 3x12 min',
              duration_minutes: 60,
              description: '3x12 min @ 90% FTP med 4 min lugn vila.',
              why: 'Stärker aerob tröskel inför Vätternrundan.',
            },
            {
              id: 'sess-2',
              date: '2026-12-25',
              sport: 'strength',
              title: 'Helkropp Basstyrka',
              duration_minutes: 45,
            },
          ],
        });
      }
      if (url.includes('/summary')) {
        return jsonResponse({
          days: [
            { date: '2026-12-24', resting_hr: 49, hrv: 68, body_battery: 84, sleep_hours: 7.8 },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const client = new RoburFormaClient({ apiKey: 'hck_abc', fetchFn: mockFetch });
    const bundle = await client.syncAthleteAndWorkouts({ days: 14 });

    expect(bundle.athlete.ftpWatts).toBe(235);
    expect(bundle.athlete.weightKg).toBe(76.5);
    expect(bundle.athlete.maxHr).toBe(188);
    expect(bundle.hrZones.length).toBe(5);
    expect(bundle.readiness.bodyBattery).toBe(84);
    expect(bundle.plannedWorkouts.length).toBe(1); // Filters to cycling/cardio playable rides
    expect(bundle.plannedWorkouts[0].title).toBe('Sweet Spot 3x12 min');
  });

  it('uploads completed workout to POST /activities and retries with strict schema on 422', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ detail: 'Extra inputs are not permitted' }, 422))
      .mockResolvedValueOnce(jsonResponse({ status: 'ok', activity_id: 'act-999' }, 201));

    const client = new RoburFormaClient({ apiKey: 'hck_abc', fetchFn: mockFetch });
    const res = await client.uploadCompletedWorkout({
      summary: {
        durationSec: 3600,
        durationMinutes: 60,
        distanceMeters: 31500,
        avgPowerWatts: 195,
        maxPowerWatts: 280,
        normalizedPowerWatts: 205,
        intensityFactor: 0.87,
        tss: 76,
        workKj: 702,
        caloriesKcal: 716,
        avgHrBpm: 152,
        maxHrBpm: 171,
        avgCadenceRpm: 89,
        aerobicDecouplingPct: 3.1,
        wattsPerBpm: 1.28,
        hrZoneSeconds: [120, 900, 1800, 780, 0],
        blockSplits: [],
      },
      workoutTitle: 'Sweet Spot 3x12 min',
      rpe: 7,
      userComment: 'Stabil känsla hela vägen',
      date: '2026-12-24',
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(secondBody.avg_hr).toBeUndefined();
    expect(secondBody.activity_type).toBe('indoor_cycling');
    expect(secondBody.notes).toContain('NP 205 W');
    expect(res.activity_id).toBe('act-999');
  });

  it('generates structured Swedish post-workout physiological analysis', () => {
    const analysis = generatePostWorkoutCoaching({
      summary: {
        durationMinutes: 60,
        avgPowerWatts: 190,
        normalizedPowerWatts: 202,
        intensityFactor: 0.86,
        tss: 74,
        avgHrBpm: 151,
        maxHrBpm: 168,
        aerobicDecouplingPct: 2.8,
        wattsPerBpm: 1.26,
        hrZoneSeconds: [100, 800, 1900, 800, 0],
        blockSplits: [
          { label: 'Intervall 1/3', targetWatts: 210, avgWatts: 209, compliancePct: 100 },
          { label: 'Intervall 2/3', targetWatts: 210, avgWatts: 211, compliancePct: 100 },
        ],
      },
      readiness: { hrv: 65, bodyBattery: 82 },
    });

    expect(analysis.headline).toBeTruthy();
    expect(analysis.insights.length).toBeGreaterThanOrEqual(3);
    expect(analysis.insights.join(' ')).toContain('2.8%');
  });
});
