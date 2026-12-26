import { targetWattsAtBlockProgress } from './workout-parser.js';

/**
 * Computes missed wall-clock ticks for background/minimized windows (#28).
 * Auto-pauses if gap exceeds maxCatchupSec (e.g. PC went to sleep).
 */
export function computeWallClockTicks(lastTickMs, nowMs, maxCatchupSec = 5) {
  const deltaMs = Math.max(0, Number(nowMs) - Number(lastTickMs));
  if (deltaMs < 1000) {
    return { ticks: 0, autoPause: false, advanceMs: 0 };
  }
  const fullSecs = Math.floor(deltaMs / 1000);
  if (fullSecs > maxCatchupSec) {
    return { ticks: 0, autoPause: true, advanceMs: deltaMs };
  }
  return {
    ticks: fullSecs,
    autoPause: false,
    advanceMs: fullSecs * 1000,
  };
}

/**
 * Pure keyboard shortcut classifier (#25) handling Escape inside inputs,
 * Space after range-slider adjustment, modal blocking, and key repeat suppression.
 */
export function classifyCockpitKeyAction({
  key,
  code,
  repeat = false,
  activeTag = '',
  activeInputType = '',
  hasOpenModal = false,
  isCockpitActive = false,
}) {
  if (key === 'Escape') {
    return 'close_modals';
  }

  const tag = String(activeTag || '').toUpperCase();
  const inpType = String(activeInputType || '').toLowerCase();
  const isTyping =
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (tag === 'INPUT' && inpType !== 'range' && inpType !== 'button' && inpType !== 'checkbox');

  if (isTyping || hasOpenModal || !isCockpitActive) {
    return null;
  }

  if (code === 'Space') {
    return repeat ? 'swallow' : 'toggle_pause';
  }
  if (key === 'ArrowUp') return 'increase';
  if (key === 'ArrowDown') return 'decrease';
  // The resistance slider uses the sideways arrows itself
  if (key === 'ArrowLeft' && inpType !== 'range') return 'turn_left';
  if (key === 'ArrowRight' && inpType !== 'range') return 'turn_right';
  return null;
}

/**
 * 1 Hz Workout Session Engine managing ERG target watts, intensity bias %,
 * manual resistance / free-ride switching, block skipping, and telemetry recording.
 */
export class WorkoutSessionEngine {
  constructor({ workout, ftpWatts = 200 }) {
    this.workout = workout;
    this.status = 'idle'; // 'idle' | 'running' | 'paused' | 'completed'
    this.ftpWatts = 200;
    this.setFtp(ftpWatts);
    this.elapsedSec = 0;
    this.intensityBiasPct = 100; // 70% .. 130%
    this.controlMode = 'erg'; // User preference; freeRide blocks override via effectiveMode (#13)
    this.manualResistancePct = 25;
    this.distanceMeters = 0;
    this.samples = [];
    this.startedAtIso = null;
    this.rideId = `ride-${Date.now()}`;
    this.finalized = false; // Prevents duplicate saves (#11)
    this.rideSource = null; // Locked to 'hardware' or 'simulator' at start (#7)
  }

  setFtp(ftpWatts) {
    // Only update FTP before the workout has started (#14)
    if (this.status !== 'idle') return this.ftpWatts;
    this.ftpWatts = Math.max(50, Math.min(600, Math.round(Number(ftpWatts) || 200)));
    return this.ftpWatts;
  }

  isFinalized() {
    return Boolean(this.finalized);
  }

  markFinalized() {
    this.finalized = true;
  }

  start(optsOrSource = null) {
    if (this.status === 'idle') {
      const now = Date.now();
      this.startedAtIso = new Date(now).toISOString();
      this.rideId = `ride-${now}`;
      const src =
        typeof optsOrSource === 'string'
          ? optsOrSource
          : optsOrSource?.rideSource || null;
      if (src) this.rideSource = src;
    }
    this.status = 'running';
  }

  pause() {
    if (this.status === 'running') {
      this.status = 'paused';
    }
  }

  resume() {
    if (this.status === 'paused') {
      this.status = 'running';
    }
  }

  stopEarly() {
    this.status = 'completed';
  }

  adjustIntensityBias(deltaPct) {
    this.intensityBiasPct = Math.max(
      70,
      Math.min(130, Math.round(this.intensityBiasPct + Number(deltaPct || 0)))
    );
    return this.intensityBiasPct;
  }

  setControlMode(mode, manualResistancePct = this.manualResistancePct) {
    this.controlMode = mode === 'resistance' ? 'resistance' : 'erg';
    if (manualResistancePct != null) {
      this.manualResistancePct = Math.max(0, Math.min(100, Number(manualResistancePct)));
    }
  }

  adjustManualResistance(deltaPct) {
    this.manualResistancePct = Math.max(
      0,
      Math.min(100, Math.round(this.manualResistancePct + Number(deltaPct || 0)))
    );
    return this.manualResistancePct;
  }

  skipToNextBlock() {
    const { currentBlockIndex } = this._locateBlock();
    const nextBlock = this.workout.blocks[currentBlockIndex + 1];
    if (nextBlock) {
      this.elapsedSec = nextBlock.startSec;
    } else {
      this.elapsedSec = this.workout.totalDurationSec;
      this.status = 'completed';
    }
    return this.getState();
  }

  _locateBlock() {
    const blocks = this.workout.blocks;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (this.elapsedSec < b.endSec) {
        const blockElapsed = Math.max(0, this.elapsedSec - b.startSec);
        const progress = b.durationSec > 0 ? blockElapsed / b.durationSec : 0;
        return {
          currentBlockIndex: i,
          currentBlock: b,
          nextBlock: blocks[i + 1] || null,
          blockElapsedSec: blockElapsed,
          blockRemainingSec: Math.max(0, b.endSec - this.elapsedSec),
          blockProgress: progress,
        };
      }
    }
    const lastIdx = Math.max(0, blocks.length - 1);
    return {
      currentBlockIndex: lastIdx,
      currentBlock: blocks[lastIdx] || null,
      nextBlock: null,
      blockElapsedSec: blocks[lastIdx]?.durationSec || 0,
      blockRemainingSec: 0,
      blockProgress: 1,
    };
  }

  getTargetErgWatts() {
    const { currentBlock, blockProgress } = this._locateBlock();
    if (!currentBlock || currentBlock.freeRide || this.controlMode === 'resistance') {
      return null;
    }
    const baseWatts = targetWattsAtBlockProgress(currentBlock, blockProgress, this.ftpWatts);
    const biased = Math.round((baseWatts * this.intensityBiasPct) / 100);
    // Safety ceiling (#8): never exceed 250% of athlete FTP
    return Math.min(biased, Math.round(this.ftpWatts * 2.5));
  }

  recordTick({
    powerWatts = 0,
    heartRateBpm = null,
    cadenceRpm = null,
    speedKmh = 0,
    timestampIso = null,
  } = {}) {
    if (this.status !== 'running') return this.getState();

    const { currentBlockIndex } = this._locateBlock();
    const targetWatts = this.getTargetErgWatts();
    const spd = Math.max(0, Number(speedKmh) || 0);
    this.distanceMeters += spd / 3.6;
    this.elapsedSec += 1;

    this.samples.push({
      elapsedSec: this.elapsedSec,
      timestampIso: timestampIso || new Date().toISOString(),
      blockIndex: currentBlockIndex,
      targetWatts,
      powerWatts: Math.max(0, Math.round(Number(powerWatts) || 0)),
      heartRateBpm: heartRateBpm != null && heartRateBpm > 0 ? Math.round(heartRateBpm) : null,
      cadenceRpm: cadenceRpm != null && cadenceRpm >= 0 ? Math.round(cadenceRpm) : null,
      speedKmh: Number(spd.toFixed(1)),
      distanceMeters: Number(this.distanceMeters.toFixed(1)),
    });

    if (this.elapsedSec >= this.workout.totalDurationSec) {
      this.status = 'completed';
    }

    return this.getState();
  }

  toCheckpoint() {
    return {
      rideId: this.rideId,
      workout: this.workout,
      ftpWatts: this.ftpWatts,
      elapsedSec: this.elapsedSec,
      intensityBiasPct: this.intensityBiasPct,
      controlMode: this.controlMode,
      manualResistancePct: this.manualResistancePct,
      distanceMeters: this.distanceMeters,
      startedAtIso: this.startedAtIso,
      rideSource: this.rideSource,
      samples: this.samples,
    };
  }

  static restoreFromCheckpoint(cp) {
    const eng = new WorkoutSessionEngine({
      workout: cp.workout,
      ftpWatts: cp.ftpWatts || 200,
    });
    eng.restoreFromCheckpoint(cp);
    return eng;
  }

  restoreFromCheckpoint(cp) {
    if (!cp) return this;
    this.ftpWatts = Math.max(50, Math.min(600, Number(cp.ftpWatts) || this.ftpWatts));
    this.elapsedSec = Math.max(0, Number(cp.elapsedSec) || 0);
    this.intensityBiasPct = Number(cp.intensityBiasPct) || 100;
    this.controlMode = cp.controlMode === 'resistance' ? 'resistance' : 'erg';
    this.manualResistancePct = Number(cp.manualResistancePct) ?? 25;
    this.distanceMeters = Number(cp.distanceMeters) || 0;
    this.startedAtIso = cp.startedAtIso || new Date().toISOString();
    const parsedStart = Date.parse(this.startedAtIso);
    this.rideId =
      typeof cp.rideId === 'string' && /^ride-\d+$/.test(cp.rideId)
        ? cp.rideId
        : `ride-${Number.isFinite(parsedStart) ? parsedStart : Date.now()}`;
    this.rideSource = cp.rideSource || null;
    this.samples = Array.isArray(cp.samples) ? cp.samples : [];
    this.status = 'paused';
    return this;
  }

  getSamples() {
    return this.samples;
  }

  getState() {
    const loc = this._locateBlock();
    const effectiveMode = loc.currentBlock?.freeRide ? 'resistance' : this.controlMode;
    return {
      rideId: this.rideId,
      status: this.status,
      finalized: this.finalized,
      rideSource: this.rideSource,
      elapsedSec: this.elapsedSec,
      totalDurationSec: this.workout.totalDurationSec,
      remainingSec: Math.max(0, this.workout.totalDurationSec - this.elapsedSec),
      controlMode: this.controlMode,
      effectiveMode,
      intensityBiasPct: this.intensityBiasPct,
      manualResistancePct: this.manualResistancePct,
      targetErgWatts: this.getTargetErgWatts(),
      distanceMeters: Math.round(this.distanceMeters),
      ...loc,
    };
  }
}
