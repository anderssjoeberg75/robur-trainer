/** Live cockpit: session control, 1 Hz loop, readouts and chart. */
import { fmtDurationClock } from '../core/format.js';
import { WorkoutSessionEngine, computeWallClockTicks } from '../core/session-engine.js';
import { classifyHrZoneIndex } from '../core/workout-analytics.js';
import { BUILT_IN_WORKOUTS, classifyPowerZone } from '../core/workout-parser.js';
import { setSimulatorEnabled } from './account.js';
import { finishAndAnalyzeSession } from './history.js';
import {
  $,
  HR_ZONE_COLORS,
  STALE_HARDWARE_MS,
  hasActiveUnfinishedRide,
  safeCssColor,
  showToast,
  state,
  syncMainRideActiveFlag,
} from './state.js';
import { switchView } from './views.js';
import {
  formatGrade,
  getWorldRide,
  isWorldOn,
  refreshWorldUi,
  resetWorldRide,
  rideWorldSecond,
} from './world.js';

/* ---------- Live Cockpit ---------- */
export function loadWorkoutIntoCockpit(workout, initialMode = 'erg', { confirmIfActive = true } = {}) {
  if (state.isFinishing) {
    showToast('Passet sparas, vänta ett ögonblick.');
    return false;
  }
  if (confirmIfActive && hasActiveUnfinishedRide()) {
    const ok = window.confirm(
      'Du har ett pågående pass med inspelad data som inte är sparat ännu. Vill du avbryta det pågående passet och byta pass?'
    );
    if (!ok) return false;
    const prevRideId = state.engine?.rideId;
    void state.ble?.releaseLoad();
    if (prevRideId) {
      window.roburDesktop.clearRideCheckpoint(prevRideId).catch(() => {});
    }
  }

  stopTickLoop();
  state.isFinishing = false;
  state.ticksSinceCheckpoint = 0;
  state.selectedWorkout = workout;
  state.engine = new WorkoutSessionEngine({
    workout,
    ftpWatts: state.settings.ftpWatts,
  });
  if (initialMode === 'resistance') {
    state.engine.setControlMode('resistance', 25);
  }
  state.recentWatts = [];
  state.maxSessionHr = 0;
  resetWorldRide();

  $('ck-workout-title').textContent = workout.title;
  $('ck-zone-badge').textContent = workout.primaryZoneLabel;
  $('ck-zone-badge').style.color = safeCssColor(workout.primaryZoneColor);
  $('btn-start-pause').textContent = '▶ Starta pass';

  syncMainRideActiveFlag();
  updateControlModeUi();
  refreshCockpitUi();
  $('modal-workout-detail').classList.add('hidden');
  switchView('cockpit');
  return true;
}

export function updateControlModeUi() {
  if (!state.engine) return;
  const st = state.engine.getState();
  const isErg = st.effectiveMode === 'erg';
  const readOnlyPowerMeter =
    state.bleStatus.trainerConnected && state.bleStatus.canControl === false;

  $('btn-mode-erg').classList.toggle('active', isErg);
  $('btn-mode-res').classList.toggle('active', !isErg);
  $('btn-mode-erg').disabled = readOnlyPowerMeter || Boolean(st.currentBlock?.freeRide);
  $('btn-mode-res').disabled = readOnlyPowerMeter;

  $('erg-controls-group').classList.toggle('hidden', !isErg);
  $('res-controls-group').classList.toggle('hidden', isErg || isWorldOn());
  $('road-controls-group').classList.toggle('hidden', isErg || !isWorldOn());
  $('view-cockpit').classList.toggle('free-riding', !isErg);
  $('btn-mode-res').textContent = isWorldOn() ? 'Fri körning (Vägens lutning)' : 'Fri körning (Motstånd)';
  $('road-controls-label').textContent = readOnlyPowerMeter
    ? 'Wattmätaren kan inte styras. Växla själv i backarna.'
    : 'KICKR följer vägens lutning';
  $('ck-bias-readout').textContent = readOnlyPowerMeter
    ? 'Ej styrbar'
    : `${st.intensityBiasPct}%`;
  $('ck-res-readout').textContent = readOnlyPowerMeter
    ? 'Ej styrbar'
    : `${st.manualResistancePct}%`;
  $('inp-res-slider').value = String(st.manualResistancePct);
  $('inp-res-slider').disabled = readOnlyPowerMeter;
}

export async function applyTrainerSetpoint() {
  if (!state.engine) return;
  const st = state.engine.getState();
  // #44: Never apply load to the trainer while idle, paused, or completed!
  if (st.status !== 'running') return;

  const isSimRide = st.rideSource === 'simulator';
  const canControlHardware =
    !isSimRide && state.bleStatus.trainerConnected && state.bleStatus.canControl;

  if (st.effectiveMode === 'erg' && st.targetErgWatts != null) {
    if (isSimRide) state.simulator.setErgWatts(st.targetErgWatts);
    if (canControlHardware) {
      await state.ble.setErgTargetWatts(st.targetErgWatts).catch(() => {});
    }
  } else if (isWorldOn()) {
    const grade = getWorldRide().trainerGradePct;
    if (isSimRide) state.simulator.setRoadGrade(grade);
    if (canControlHardware) {
      await state.ble.setRoadGradePercent(grade).catch(() => {});
    }
  } else {
    if (isSimRide) {
      state.simulator.setManualResistancePercent(st.manualResistancePct);
    }
    if (canControlHardware) {
      await state.ble.setManualResistancePercent(st.manualResistancePct).catch(() => {});
    }
  }
}

export function pauseCurrentSession(toastMessage = '') {
  if (!state.engine || state.engine.getState().status !== 'running') return;
  state.engine.pause();
  $('btn-start-pause').textContent = '▶ Fortsätt (Space)';
  stopTickLoop();
  void state.ble?.releaseLoad();
  syncMainRideActiveFlag();
  if (state.engine.getSamples().length > 0) {
    window.roburDesktop.saveRideCheckpoint(state.engine.toCheckpoint()).catch(() => {});
  }
  if (toastMessage) showToast(toastMessage, true);
}

export function startOrPauseSession() {
  if (state.isFinishing) return;
  if (!state.engine) {
    loadWorkoutIntoCockpit(state.selectedWorkout || BUILT_IN_WORKOUTS[0], 'erg', {
      confirmIfActive: false,
    });
  }
  let st = state.engine.getState();

  if (st.status === 'completed' || state.engine.isFinalized()) {
    loadWorkoutIntoCockpit(state.selectedWorkout || BUILT_IN_WORKOUTS[0], 'erg', {
      confirmIfActive: false,
    });
    st = state.engine.getState();
  }

  if (st.status === 'idle' && !state.bleStatus.trainerConnected && !state.settings.useSimulator) {
    setSimulatorEnabled(true, false);
    state.simulatorAutoEnabled = true;
    showToast(
      'Simulator aktiverades för provkörning (sparas endast lokalt). Anslut Wahoo KICKR för riktiga pass!'
    );
  }

  if (
    st.status === 'paused' &&
    st.rideSource === 'hardware' &&
    !state.bleStatus.trainerConnected
  ) {
    showToast('Wahoo KICKR är frånkopplad — anslut trainern igen innan du återupptar passet.', true);
    return;
  }

  if (st.status === 'idle' || st.status === 'paused') {
    if (st.status === 'idle') {
      const rideSource =
        state.settings.useSimulator || !state.bleStatus.trainerConnected
          ? 'simulator'
          : 'hardware';
      state.engine.start({ rideSource });
    } else {
      state.engine.resume();
    }
    $('btn-start-pause').textContent = '⏸ Pausa (Space)';
    syncMainRideActiveFlag();
    refreshCockpitUi();
    startTickLoop();
  } else if (st.status === 'running') {
    pauseCurrentSession();
  }
}

export function getFreshHardwareHr() {
  if (!state.bleStatus.hrConnected) return null;
  const lastHrMs = state.ble?.lastHrTimestampMs || 0;
  // #57: Do not record frozen heart rate if HR strap stopped transmitting > 5s ago
  if (lastHrMs > 0 && Date.now() - lastHrMs > STALE_HARDWARE_MS) {
    return null;
  }
  return state.liveSensor.heartRateBpm;
}

export function collectCurrentSample(rideSource) {
  if (rideSource === 'simulator') {
    const simOut = state.simulator.tick(1);
    const liveHr = getFreshHardwareHr();
    return {
      powerWatts: simOut.powerWatts,
      cadenceRpm: simOut.cadenceRpm,
      speedKmh: simOut.speedKmh,
      heartRateBpm: liveHr ?? simOut.heartRateBpm,
    };
  }

  const lastTelemetryMs = state.ble?.lastTelemetryTimestampMs || 0;
  const isTrainerStale =
    !state.bleStatus.trainerConnected ||
    (lastTelemetryMs > 0 && Date.now() - lastTelemetryMs > STALE_HARDWARE_MS);

  const freshHr =
    getFreshHardwareHr() ??
    (!isTrainerStale && !state.bleStatus.hrConnected ? state.liveSensor.heartRateBpm : null);

  if (isTrainerStale) {
    return {
      powerWatts: 0,
      cadenceRpm: 0,
      speedKmh: 0,
      heartRateBpm: freshHr,
    };
  }
  return {
    ...state.liveSensor,
    heartRateBpm: freshHr,
  };
}

export function startTickLoop() {
  stopTickLoop();
  state.lastTickWallMs = performance.now();
  void applyTrainerSetpoint();

  state.tickTimer = setInterval(() => {
    if (!state.engine || state.engine.getState().status !== 'running') return;

    const { ticks, autoPause, advanceMs } = computeWallClockTicks(
      state.lastTickWallMs,
      performance.now(),
      5
    );
    if (autoPause) {
      pauseCurrentSession('Datorn vilade under passet — passet pausades automatiskt.');
      return;
    }
    if (ticks <= 0) return;
    state.lastTickWallMs += advanceMs;

    void applyTrainerSetpoint();

    let latestSample = state.liveSensor;
    let nextState = state.engine.getState();
    const nowMs = Date.now();

    for (let i = 0; i < ticks; i++) {
      if (state.engine.getState().status !== 'running') break;
      latestSample = rideWorldSecond(collectCurrentSample(nextState.rideSource || 'hardware'));

      state.recentWatts.push(latestSample.powerWatts || 0);
      if (state.recentWatts.length > 3) state.recentWatts.shift();
      if (latestSample.heartRateBpm && latestSample.heartRateBpm > state.maxSessionHr) {
        state.maxSessionHr = latestSample.heartRateBpm;
      }

      nextState = state.engine.recordTick({
        ...latestSample,
        // Catch-up ticks happened earlier: space them one second apart (#80)
        timestampIso: new Date(nowMs - (ticks - 1 - i) * 1000).toISOString(),
      });
      state.ticksSinceCheckpoint += 1;
    }

    updateControlModeUi();
    refreshCockpitUi(latestSample);

    if (state.ticksSinceCheckpoint >= 15 && nextState.status === 'running') {
      state.ticksSinceCheckpoint = 0;
      window.roburDesktop.saveRideCheckpoint(state.engine.toCheckpoint()).catch(() => {});
    }

    if (nextState.status === 'completed') {
      void finishAndAnalyzeSession();
    }
  }, 250);
}

export function stopTickLoop() {
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

export function refreshCockpitUi(latestSample = state.liveSensor) {
  if (!state.engine) return;
  const st = state.engine.getState();
  const ftp = state.engine.ftpWatts || state.settings.ftpWatts;
  const watts = latestSample.powerWatts ?? 0;
  const avg3s =
    state.recentWatts.length > 0
      ? Math.round(state.recentWatts.reduce((a, b) => a + b, 0) / state.recentWatts.length)
      : watts;

  // #45: Clearly show when current session is locked to simulator telemetry
  $('ck-sim-badge')?.classList.toggle('hidden', st.rideSource !== 'simulator');

  $('ck-live-watts').textContent = String(watts);
  $('ck-3s-watts').textContent = `${avg3s} W`;
  $('ck-target-watts').textContent =
    st.targetErgWatts != null
      ? `${st.targetErgWatts} W`
      : isWorldOn()
        ? `Lutning ${formatGrade(getWorldRide().trainerGradePct)}`
        : `Motstånd ${st.manualResistancePct}%`;

  const pz = classifyPowerZone(watts / ftp);
  $('ck-power-zone-pill').textContent = pz.label;
  $('ck-power-zone-pill').style.color = safeCssColor(pz.color);

  const hr = latestSample.heartRateBpm;
  $('ck-live-hr').textContent = hr ? String(hr) : '--';
  $('ck-hr-pct').textContent =
    hr && state.settings.maxHr ? `${Math.round((hr / state.settings.maxHr) * 100)}%` : '--%';
  $('ck-hr-max').textContent = state.maxSessionHr > 0 ? `${state.maxSessionHr} bpm` : '-- bpm';

  const hzIdx = classifyHrZoneIndex(hr, state.hrZones);
  if (hzIdx != null) {
    const hz = state.hrZones[hzIdx];
    $('ck-hr-zone-pill').textContent = `Z${hzIdx + 1} (${hz.min_bpm}–${hz.max_bpm})`;
    $('ck-hr-zone-pill').style.color = HR_ZONE_COLORS[hzIdx];
  } else {
    $('ck-hr-zone-pill').textContent = 'Väntar puls';
    $('ck-hr-zone-pill').style.color = '#94a3b8';
  }

  $('ck-current-block-name').textContent = st.currentBlock?.label || 'Block';
  $('ck-block-counter').textContent = `${st.currentBlockIndex + 1} / ${state.selectedWorkout.blocks.length}`;
  $('ck-block-remaining').textContent = fmtDurationClock(st.blockRemainingSec);
  $('ck-block-progress-fill').style.width = `${Math.min(100, st.blockProgress * 100).toFixed(1)}%`;

  if (st.nextBlock) {
    const nw = st.nextBlock.freeRide
      ? 'Fri körning'
      : `${Math.round(st.nextBlock.powerStartPct * ftp * (st.intensityBiasPct / 100))} W`;
    $('ck-next-block-label').textContent = `Nästa: ${st.nextBlock.label} (${fmtDurationClock(st.nextBlock.durationSec)} @ ${nw})`;
  } else {
    $('ck-next-block-label').textContent = 'Sista blocket i passet!';
  }

  $('ck-live-cadence').textContent =
    latestSample.cadenceRpm != null ? String(latestSample.cadenceRpm) : '--';
  $('ck-live-speed').textContent = (latestSample.speedKmh || 0).toFixed(1);
  $('ck-elapsed-time').textContent = fmtDurationClock(st.elapsedSec);
  $('ck-total-remaining').textContent = `/ -${fmtDurationClock(st.remainingSec)}`;
  $('ck-distance-km').textContent = (st.distanceMeters / 1000).toFixed(2);

  const strip = $('ck-upcoming-strip');
  strip.innerHTML = '';
  state.selectedWorkout.blocks
    .slice(st.currentBlockIndex, st.currentBlockIndex + 4)
    .forEach((b, idx) => {
      const chip = document.createElement('div');
      chip.className = 'up-chip';
      chip.style.borderLeftColor = safeCssColor(b.zoneColor);
      const w = b.freeRide ? 'Fri' : `${Math.round(b.powerStartPct * ftp)}W`;
      chip.textContent = `${idx === 0 ? '▶ ' : ''}${b.label} · ${fmtDurationClock(b.durationSec)} (${w})`;
      strip.appendChild(chip);
    });

  refreshWorldUi();
  drawCockpitCanvas();
}

export function drawCockpitCanvas() {
  const canvas = $('cockpit-canvas');
  if (!canvas || !state.selectedWorkout) return;
  const ctx = canvas.getContext('2d');
  const height = isWorldOn() ? 120 : 290; // A low strip leaves the view to the 3D world
  const width = (isWorldOn() && canvas.clientWidth) || 1240;
  if (canvas.height !== height) canvas.height = height;
  if (canvas.width !== width) canvas.width = width;
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const workout = state.selectedWorkout;
  const ftp = state.engine ? state.engine.ftpWatts : state.settings.ftpWatts;
  const maxWattsScale = Math.max(ftp * 1.45, 260);
  const totalSec = Math.max(1, workout.totalDurationSec);
  const yForWatts = (watts) => H - 18 - Math.min(H - 26, (watts / maxWattsScale) * (H - 30));

  for (const b of workout.blocks) {
    const x1 = (b.startSec / totalSec) * W;
    const x2 = (b.endSec / totalSec) * W;
    const w1 = b.freeRide ? ftp * 0.65 : b.powerStartPct * ftp;
    const w2 = b.freeRide ? ftp * 0.65 : b.powerEndPct * ftp;
    const zc = safeCssColor(b.zoneColor);

    ctx.fillStyle = `${zc}55`;
    ctx.strokeStyle = zc;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x1, H - 18);
    ctx.lineTo(x1, yForWatts(w1));
    ctx.lineTo(x2, yForWatts(w2));
    ctx.lineTo(x2, H - 18);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  const ftpY = yForWatts(ftp);
  ctx.save();
  ctx.strokeStyle = '#fbbf24';
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.moveTo(0, ftpY);
  ctx.lineTo(W, ftpY);
  ctx.stroke();
  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 12px Segoe UI';
  ctx.fillText(`FTP ${ftp} W`, W - 82, ftpY - 6);
  ctx.restore();

  const samples = state.engine ? state.engine.getSamples() : [];
  if (samples.length > 1) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    samples.forEach((s, i) => {
      const x = (Math.min(totalSec, s.elapsedSec) / totalSec) * W;
      const y = yForWatts(s.powerWatts);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const hrSamples = samples.filter((s) => s.heartRateBpm);
    if (hrSamples.length > 1) {
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.beginPath();
      hrSamples.forEach((s, i) => {
        const x = (Math.min(totalSec, s.elapsedSec) / totalSec) * W;
        const hrNorm = Math.max(0, Math.min(1, (s.heartRateBpm - 60) / 145));
        const y = H - 18 - hrNorm * (H - 34);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
  }

  if (state.engine) {
    const el = state.engine.getState().elapsedSec;
    const px = (Math.min(totalSec, el) / totalSec) * W;
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, H - 18);
    ctx.stroke();
  }
}

const SHORT_RIDE_SEC = 120;

/** Asks before a very short ride is saved and uploaded. Pauses while the question is open. */
function confirmShortRide() {
  const sec = state.engine.getSamples().length;
  if (sec === 0 || sec >= SHORT_RIDE_SEC) return true;
  const wasRunning = state.engine.getState().status === 'running';
  pauseCurrentSession();
  const ok = window.confirm(
    `Passet är bara ${fmtDurationClock(sec)} långt. Vill du avsluta och spara det?`
  );
  if (!ok && wasRunning) startOrPauseSession();
  return ok;
}

export function requestFinishRide() {
  if (!state.engine || state.isFinishing || state.engine.isFinalized()) return;
  if (confirmShortRide()) void finishAndAnalyzeSession();
}

export function skipBlock() {
  if (!state.engine) return;
  if (!state.engine.getState().nextBlock) {
    requestFinishRide(); // Skipping the last block ends the ride
    return;
  }
  state.engine.skipToNextBlock();
  updateControlModeUi();
  void applyTrainerSetpoint();
  refreshCockpitUi();
}

export function setResistanceFromSlider(percent) {
  if (!state.engine) return;
  const st = state.engine.getState();
  // In a free-ride block the slider sets the load only; ERG resumes in the next block (#64)
  state.engine.setControlMode(st.currentBlock?.freeRide ? st.controlMode : 'resistance', percent);
  updateControlModeUi();
  void applyTrainerSetpoint();
  refreshCockpitUi();
}
