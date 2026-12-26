/** Shared renderer state and small DOM helpers. */
import { TrainerSimulator } from '../core/simulator.js';
import { BUILT_IN_WORKOUTS, computeLocalHrZones } from '../core/workout-parser.js';

export const HR_ZONE_COLORS = ['#64748b', '#3b82f6', '#10b981', '#f59e0b', '#ef4444'];
export const STALE_HARDWARE_MS = 5000;

export function safeCssColor(color, fallback = '#3b82f6') {
  return /^#[0-9a-fA-F]{3,8}$/.test(String(color || '')) ? color : fallback;
}

export const state = {
  settings: {
    ftpWatts: 200,
    weightKg: 78,
    maxHr: 186,
    maxHrSource: 'default',
    restingHr: 55,
    customHrZones: null,
    loggedIn: false,
    email: '',
    autoUpload: true,
    useSimulator: false,
  },
  pendingMfaChallengeId: null,
  strava: {
    connected: false,
    clientId: '',
    hasClientSecret: false,
    athleteName: '',
  },
  hrZones: computeLocalHrZones(186, 55),
  readiness: {},
  plannedWorkouts: [],
  savedCustomWorkouts: [],
  selectedWorkout: BUILT_IN_WORKOUTS[4] || BUILT_IN_WORKOUTS[0],
  previewWorkout: null,
  builderDraftSteps: [],
  recoveredCheckpoint: null,

  engine: null,
  tickTimer: null,
  lastTickWallMs: 0,
  ticksSinceCheckpoint: 0,
  isFinishing: false,
  bleCancelledByUser: false,
  lastDetailTriggerEl: null,
  simulatorAutoEnabled: false, // Turned on by the app because no trainer was connected
  simulator: new TrainerSimulator({ ftpWatts: 200 }),
  ble: null,
  bleStatus: { trainerConnected: false, hrConnected: false, canControl: false },
  liveSensor: { powerWatts: 0, cadenceRpm: null, speedKmh: 0, heartRateBpm: null },
  recentWatts: [],
  maxSessionHr: 0,
  lastCompleted: null,
};

export function $(id) {
  return document.getElementById(id);
}

export function showToast(msg, isError = false) {
  const bar = $('toast-bar');
  if (!bar) return;
  bar.textContent = msg;
  bar.classList.toggle('error', isError);
  bar.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => bar.classList.add('hidden'), 5500);
}

export function hasActiveUnfinishedRide() {
  if (!state.engine || state.engine.isFinalized()) return false;
  const st = state.engine.getState();
  return (
    st.status === 'running' ||
    (st.status === 'paused' && state.engine.getSamples().length > 0)
  );
}

export function syncMainRideActiveFlag() {
  window.roburDesktop?.setRideActive?.(hasActiveUnfinishedRide()).catch?.(() => {});
}
