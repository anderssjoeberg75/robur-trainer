/**
 * Built-in physiological & flywheel simulator for testing ERG and Manual Resistance
 * modes without a physical Wahoo KICKR or BLE Heart Rate strap attached.
 */

export function estimateSpeedKmhFromWatts(watts, weightKg = 78) {
  const p = Math.max(0, Number(watts) || 0);
  if (p <= 1) return 0;
  // Simplified flat-road aero + rolling resistance equilibrium: P ≈ 0.24 * v^3 + 3.2 * v (v in m/s)
  let low = 0;
  let high = 25;
  const crrTerm = 9.81 * weightKg * 0.004;
  const aeroTerm = 0.5 * 1.225 * 0.32;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    const needed = aeroTerm * mid * mid * mid + crrTerm * mid;
    if (needed < p) low = mid;
    else high = mid;
  }
  return ((low + high) / 2) * 3.6;
}

export class TrainerSimulator {
  constructor({
    ftpWatts = 200,
    restingHr = 56,
    maxHr = 186,
    weightKg = 78,
    jitterWatts = 3,
  } = {}) {
    this.ftpWatts = ftpWatts;
    this.restingHr = restingHr;
    this.maxHr = maxHr;
    this.weightKg = weightKg;
    this.jitterWatts = jitterWatts;

    this.mode = 'erg'; // 'erg' | 'resistance'
    this.targetErgWatts = 100;
    this.resistancePercent = 25;

    this.currentPower = 90;
    this.currentCadence = 86;
    this.currentHr = restingHr + 25;
    this.phase = 0;
  }

  updateAthlete({ ftpWatts, restingHr, maxHr, weightKg } = {}) {
    if (ftpWatts) this.ftpWatts = ftpWatts;
    if (restingHr) this.restingHr = restingHr;
    if (maxHr) this.maxHr = maxHr;
    if (weightKg) this.weightKg = weightKg;
  }

  setErgWatts(watts) {
    this.mode = 'erg';
    this.targetErgWatts = Math.max(0, Math.min(1800, Math.round(Number(watts) || 0)));
  }

  setManualResistancePercent(percent) {
    this.mode = 'resistance';
    this.resistancePercent = Math.max(0, Math.min(100, Number(percent) || 0));
  }

  tick(dtSeconds = 1) {
    this.phase += dtSeconds;

    const desiredWatts =
      this.mode === 'erg'
        ? this.targetErgWatts
        : Math.round(45 + (this.resistancePercent / 100) * this.ftpWatts * 1.65);

    // Smooth flywheel inertia (tau ~ 1.8s)
    const alphaPower = 1 - Math.exp(-dtSeconds / 1.8);
    this.currentPower += (desiredWatts - this.currentPower) * alphaPower;

    const oscillation =
      this.jitterWatts > 0 ? Math.sin(this.phase * 1.7) * this.jitterWatts : 0;
    const powerWatts = Math.max(0, Math.round(this.currentPower + oscillation));

    // Natural cadence scaled subtly with effort
    const intensityRatio = this.ftpWatts > 0 ? powerWatts / this.ftpWatts : 0.6;
    const targetCadence = Math.min(
      105,
      Math.max(72, 82 + intensityRatio * 10 + (this.jitterWatts > 0 ? Math.cos(this.phase * 0.9) * 1.5 : 0))
    );
    this.currentCadence += (targetCadence - this.currentCadence) * 0.35;
    const cadenceRpm = Math.round(this.currentCadence);

    // First-order physiological HR lag (tau ~ 24s)
    const hrReserve = Math.max(40, this.maxHr - this.restingHr);
    const steadyHrFraction = Math.min(1.0, 0.22 + 0.66 * intensityRatio);
    const targetHr = this.restingHr + hrReserve * steadyHrFraction;
    const alphaHr = 1 - Math.exp(-dtSeconds / 24);
    this.currentHr += (targetHr - this.currentHr) * alphaHr;
    const heartRateBpm = Math.max(
      this.restingHr,
      Math.min(this.maxHr, Math.round(this.currentHr))
    );

    const speedKmh = Number(estimateSpeedKmhFromWatts(powerWatts, this.weightKg).toFixed(1));

    return {
      mode: this.mode,
      powerWatts,
      cadenceRpm,
      heartRateBpm,
      speedKmh,
      targetWatts: this.mode === 'erg' ? this.targetErgWatts : null,
      resistancePercent: this.mode === 'resistance' ? this.resistancePercent : null,
    };
  }
}
