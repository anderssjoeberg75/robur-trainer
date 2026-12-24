import { targetWattsAtBlockProgress } from './workout-parser.js';

/**
 * 1 Hz Workout Session Engine managing ERG target watts, intensity bias %,
 * manual resistance / free-ride switching, block skipping, and telemetry recording.
 */
export class WorkoutSessionEngine {
  constructor({ workout, ftpWatts = 200 }) {
    this.workout = workout;
    this.ftpWatts = Math.max(50, Number(ftpWatts) || 200);
    this.status = 'idle'; // 'idle' | 'running' | 'paused' | 'completed'
    this.elapsedSec = 0;
    this.intensityBiasPct = 100; // 70% .. 130%
    this.controlMode = workout.blocks[0]?.freeRide ? 'resistance' : 'erg';
    this.manualResistancePct = 25;
    this.distanceMeters = 0;
    this.samples = [];
    this.startedAtIso = null;
  }

  start() {
    if (this.status === 'idle') {
      this.startedAtIso = new Date().toISOString();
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
      if (nextBlock.freeRide) this.controlMode = 'resistance';
    } else {
      this.elapsedSec = this.workout.totalDurationSec;
      this.status = 'completed';
    }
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
    return Math.round((baseWatts * this.intensityBiasPct) / 100);
  }

  recordTick({ powerWatts = 0, heartRateBpm = null, cadenceRpm = null, speedKmh = 0 } = {}) {
    if (this.status !== 'running') return this.getState();

    const { currentBlockIndex } = this._locateBlock();
    const targetWatts = this.getTargetErgWatts();
    const spd = Math.max(0, Number(speedKmh) || 0);
    this.distanceMeters += spd / 3.6;
    this.elapsedSec += 1;

    this.samples.push({
      elapsedSec: this.elapsedSec,
      timestampIso: new Date().toISOString(),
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

  getSamples() {
    return this.samples;
  }

  getState() {
    const loc = this._locateBlock();
    return {
      status: this.status,
      elapsedSec: this.elapsedSec,
      totalDurationSec: this.workout.totalDurationSec,
      remainingSec: Math.max(0, this.workout.totalDurationSec - this.elapsedSec),
      controlMode: this.controlMode,
      intensityBiasPct: this.intensityBiasPct,
      manualResistancePct: this.manualResistancePct,
      targetErgWatts: this.getTargetErgWatts(),
      distanceMeters: Math.round(this.distanceMeters),
      ...loc,
    };
  }
}
