/**
 * Built-in physiological & flywheel simulator for testing ERG and Manual Resistance
 * modes without a physical Wahoo KICKR or BLE Heart Rate strap attached.
 */

const GRAVITY = 9.81;
const AERO_TERM = 0.5 * 1.225 * 0.32;
const ROLLING_COEFF = 0.004;
const BIKE_KG = 9;
const MAX_DESCENT_MPS = 80 / 3.6; // Riders brake; the world never goes faster than 80 km/h

const finite = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

/** Rolling resistance plus the pull of the hill, in newtons (negative downhill). */
function roadForce(weightKg, gradePct) {
  const slope = Math.max(-25, Math.min(25, gradePct)) / 100;
  const alongSlope = slope / Math.hypot(1, slope);
  return GRAVITY * weightKg * ROLLING_COEFF + GRAVITY * (weightKg + BIKE_KG) * alongSlope;
}

/** Steady-state speed for a given power, rider weight and road grade. */
export function estimateSpeedKmhFromWatts(watts, weightKg = 78, gradePct = 0) {
  const p = Math.max(0, Number(watts) || 0);
  const grade = finite(gradePct, 0);
  if (p <= 1 && grade >= 0) return 0;
  // Equilibrium: P = (aero * v^2 + rolling + hill) * v, with v in m/s
  let low = 0;
  let high = grade < 0 ? MAX_DESCENT_MPS : 25;
  const constantForce = roadForce(finite(weightKg, 78), grade);
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    const needed = AERO_TERM * mid * mid * mid + constantForce * mid;
    if (needed < p) low = mid;
    else high = mid;
  }
  return ((low + high) / 2) * 3.6;
}

/**
 * Moves the speed (m/s) forward in time. The mass of rider and bike gives momentum, so a
 * change of watts or grade between two 1 Hz samples never makes the speed jump.
 */
export function advanceRiderSpeed(
  speedMps,
  { watts = 0, weightKg = 78, gradePct = 0, dtSeconds = 1 } = {}
) {
  const kg = finite(weightKg, 78);
  const p = Math.max(0, finite(watts, 0));
  const constantForce = roadForce(kg, finite(gradePct, 0));
  let v = Math.max(0, finite(speedMps, 0));
  const steps = Math.max(1, Math.ceil(finite(dtSeconds, 1) / 0.05));
  const dt = finite(dtSeconds, 1) / steps;
  for (let i = 0; i < steps; i++) {
    // From a standstill the pedals always overcome the hill, but the start is never explosive
    const push = Math.min(p / Math.max(0.3, v), Math.max(0, constantForce) + (kg + BIKE_KG) * 1.2);
    const force = push - AERO_TERM * v * v - constantForce;
    v = Math.max(0, Math.min(MAX_DESCENT_MPS, v + (force / (kg + BIKE_KG)) * dt));
  }
  return v;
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

    this.mode = 'erg'; // 'erg' | 'resistance' | 'road'
    this.roadGradePct = 0;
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

  /** Free riding in the 3D world: the simulated rider answers to the hill. */
  setRoadGrade(gradePct) {
    this.mode = 'road';
    this.roadGradePct = Math.max(-25, Math.min(25, Number(gradePct) || 0));
  }

  _desiredWatts() {
    if (this.mode === 'erg') return this.targetErgWatts;
    if (this.mode === 'road') {
      const share = Math.max(0.3, Math.min(1.05, 0.7 + this.roadGradePct * 0.04));
      return Math.round(share * this.ftpWatts);
    }
    return Math.round(45 + (this.resistancePercent / 100) * this.ftpWatts * 1.65);
  }

  tick(dtSeconds = 1) {
    this.phase += dtSeconds;

    const desiredWatts = this._desiredWatts();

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
    // Lower gear ratio left on a climb: cadence drops
    const climbDrop = this.mode === 'road' ? Math.max(0, this.roadGradePct) * 1.6 : 0;
    this.currentCadence += (targetCadence - climbDrop - this.currentCadence) * 0.35;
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
