import { describe, it, expect, vi } from 'vitest';
import { dispatchCompletedWorkout } from '../src/core/auto-dispatch.js';

const dummyCompleted = {
  id: 'ride-42',
  workoutTitle: 'Sweet Start 3x15',
  startedAtIso: '2026-12-24T09:00:00.000Z',
  summary: {
    durationSec: 3600,
    durationMinutes: 60,
    distanceMeters: 31200,
    avgPowerWatts: 190,
    maxPowerWatts: 250,
    normalizedPowerWatts: 198,
    intensityFactor: 0.88,
    tss: 77,
    workKj: 684,
    caloriesKcal: 698,
    avgHrBpm: 150,
    maxHrBpm: 168,
    avgCadenceRpm: 88,
    aerobicDecouplingPct: 2.5,
    wattsPerBpm: 1.27,
    hrZoneSeconds: [60, 900, 1800, 840, 0],
    blockSplits: [],
  },
  samples: [
    {
      elapsedSec: 1,
      powerWatts: 190,
      heartRateBpm: 145,
      cadenceRpm: 88,
      speedKmh: 31.2,
      distanceMeters: 8.7,
    },
  ],
};

describe('dispatchCompletedWorkout (Automatic Zero-Prompt Upload on Ride Finish)', () => {
  it('skips cloud uploads cleanly when running purely standalone (neither connected)', async () => {
    const uploadRobur = vi.fn();
    const uploadStrava = vi.fn();

    const res = await dispatchCompletedWorkout({
      completedRide: dummyCompleted,
      roburConnected: false,
      stravaConnected: false,
      uploadRoburFn: uploadRobur,
      uploadStravaFn: uploadStrava,
    });

    expect(uploadRobur).not.toHaveBeenCalled();
    expect(uploadStrava).not.toHaveBeenCalled();
    expect(res.robur.status).toBe('skipped');
    expect(res.strava.status).toBe('skipped');
  });

  it('sends immediately to RoburformaAI without asking when RoburformaAI is connected', async () => {
    const uploadRobur = vi.fn().mockResolvedValue({ activity_id: 'rob-123' });
    const uploadStrava = vi.fn();

    const res = await dispatchCompletedWorkout({
      completedRide: dummyCompleted,
      roburConnected: true,
      stravaConnected: false,
      uploadRoburFn: uploadRobur,
      uploadStravaFn: uploadStrava,
    });

    expect(uploadRobur).toHaveBeenCalledTimes(1);
    expect(uploadStrava).not.toHaveBeenCalled();
    expect(res.robur.status).toBe('sent');
    expect(res.robur.data.activity_id).toBe('rob-123');
    expect(res.strava.status).toBe('skipped');
  });

  it('sends 1 Hz .TCX immediately to Strava without asking when Strava is connected', async () => {
    const uploadRobur = vi.fn();
    const uploadStrava = vi.fn().mockResolvedValue({
      activityId: 999888,
      activityUrl: 'https://www.strava.com/activities/999888',
    });

    const res = await dispatchCompletedWorkout({
      completedRide: dummyCompleted,
      roburConnected: false,
      stravaConnected: true,
      uploadRoburFn: uploadRobur,
      uploadStravaFn: uploadStrava,
    });

    expect(uploadStrava).toHaveBeenCalledTimes(1);
    const arg = uploadStrava.mock.calls[0][0];
    expect(arg.tcxXml).toContain('<TrainingCenterDatabase');
    expect(arg.name).toBe('Sweet Start 3x15');
    expect(uploadRobur).not.toHaveBeenCalled();
    expect(res.strava.status).toBe('sent');
    expect(res.strava.data.activityUrl).toBe('https://www.strava.com/activities/999888');
  });

  it('sends to BOTH Strava and RoburformaAI in parallel when both are connected, isolating errors', async () => {
    const uploadRobur = vi.fn().mockRejectedValue(new Error('Tillfälligt nätverksfel'));
    const uploadStrava = vi.fn().mockResolvedValue({
      activityId: 777,
      activityUrl: 'https://www.strava.com/activities/777',
    });

    const res = await dispatchCompletedWorkout({
      completedRide: dummyCompleted,
      roburConnected: true,
      stravaConnected: true,
      uploadRoburFn: uploadRobur,
      uploadStravaFn: uploadStrava,
    });

    expect(uploadRobur).toHaveBeenCalledTimes(1);
    expect(uploadStrava).toHaveBeenCalledTimes(1);
    expect(res.strava.status).toBe('sent');
    expect(res.robur.status).toBe('error');
    expect(res.robur.error).toContain('nätverksfel');
  });
});
