import { exportSessionTcx } from './workout-analytics.js';
import { localDateString, cleanIpcError } from './format.js';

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
 * Simulator rides are stored locally only and never auto-uploaded (#7).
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
  if (completedRide?.rideSource === 'simulator') {
    const skippedSim = {
      status: 'skipped_simulator',
      reason: 'Simulatorpass sparas endast lokalt och laddas inte upp automatiskt.',
    };
    onRoburState(skippedSim);
    onStravaState(skippedSim);
    return { robur: skippedSim, strava: skippedSim };
  }

  const summary = completedRide.summary;
  const workoutTitle = completedRide.workoutTitle || 'Trainerpass';
  const rideStartDate = completedRide.startedAtIso
    ? new Date(completedRide.startedAtIso)
    : new Date();
  const validStart = Number.isNaN(rideStartDate.getTime()) ? new Date() : rideStartDate;
  const dateIso = localDateString(validStart);
  const startTime = `${String(validStart.getHours()).padStart(2, '0')}:${String(
    validStart.getMinutes()
  ).padStart(2, '0')}`;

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
        startTime,
        clientActivityId: completedRide.id || null,
      });
      const sent = { status: 'sent', data };
      onRoburState(sent);
      return sent;
    } catch (err) {
      const failed = { status: 'error', error: cleanIpcError(err) };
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
      const description = `RoburIndoorCycling (Wahoo KICKR) • NP ${summary.normalizedPowerWatts} W • Snitt ${summary.avgPowerWatts} W • TSS ${summary.tss}${summary.avgHrBpm ? ` • Snittpuls ${summary.avgHrBpm} bpm` : ''}`;
      const data = await uploadStravaFn({
        tcxXml,
        name: workoutTitle,
        description,
        externalId: `${completedRide.id || `robur-${Date.now()}`}.tcx`,
      });
      const sent = data?.pending
        ? { status: 'pending', data }
        : { status: 'sent', data };
      onStravaState(sent);
      return sent;
    } catch (err) {
      const failed = { status: 'error', error: cleanIpcError(err) };
      onStravaState(failed);
      return failed;
    }
  };

  const [robur, strava] = await Promise.all([roburTask(), stravaTask()]);
  return { robur, strava };
}
