import { exportSessionTcx } from './workout-analytics.js';

/**
 * Infers a realistic 1-10 RPE automatically from achieved Intensity Factor (IF)
 * so completed rides can be dispatched immediately with zero user prompt.
 */
export function inferRpeFromIntensity(intensityFactor = 0.75) {
  const f = Number(intensityFactor) || 0.75;
  if (f >= 1.02) return 9;
  if (f >= 0.92) return 8;
  if (f >= 0.82) return 7;
  if (f >= 0.72) return 6;
  if (f >= 0.60) return 5;
  return 4;
}

/**
 * Immediately dispatches a completed ride to RoburformaAI and/or Strava
 * in parallel without asking whenever either service is connected.
 */
export async function dispatchCompletedWorkout({
  completedRide,
  roburConnected = false,
  stravaConnected = false,
  uploadRoburFn,
  uploadStravaFn,
  onRoburState = () => {},
  onStravaState = () => {},
}) {
  const summary = completedRide.summary;
  const workoutTitle = completedRide.workoutTitle || 'Trainerpass';
  const dateIso = new Date().toISOString().slice(0, 10);

  const roburTask = async () => {
    if (!roburConnected || typeof uploadRoburFn !== 'function') {
      const skipped = { status: 'skipped' };
      onRoburState(skipped);
      return skipped;
    }
    onRoburState({ status: 'sending' });
    try {
      const data = await uploadRoburFn({
        summary,
        workoutTitle,
        rpe: inferRpeFromIntensity(summary.intensityFactor),
        userComment: '',
        date: dateIso,
      });
      const sent = { status: 'sent', data };
      onRoburState(sent);
      return sent;
    } catch (err) {
      const failed = { status: 'error', error: err.message || String(err) };
      onRoburState(failed);
      return failed;
    }
  };

  const stravaTask = async () => {
    if (!stravaConnected || typeof uploadStravaFn !== 'function') {
      const skipped = { status: 'skipped' };
      onStravaState(skipped);
      return skipped;
    }
    onStravaState({ status: 'sending' });
    try {
      const tcxXml = exportSessionTcx(completedRide);
      const description = `RoburTrainer (Wahoo KICKR) • NP ${summary.normalizedPowerWatts} W • Snitt ${summary.avgPowerWatts} W • TSS ${summary.tss}${summary.avgHrBpm ? ` • Snittpuls ${summary.avgHrBpm} bpm` : ''}`;
      const data = await uploadStravaFn({
        tcxXml,
        name: workoutTitle,
        description,
        externalId: `${completedRide.id || `robur-${Date.now()}`}.tcx`,
      });
      const sent = { status: 'sent', data };
      onStravaState(sent);
      return sent;
    } catch (err) {
      const failed = { status: 'error', error: err.message || String(err) };
      onStravaState(failed);
      return failed;
    }
  };

  const [robur, strava] = await Promise.all([roburTask(), stravaTask()]);
  return { robur, strava };
}
