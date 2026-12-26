/** One ride in the 3D world, stepped at 1 Hz: watts in, speed and road grade out. */
import { DEFAULT_ROUTE_ID, RideNavigator } from './nordmarken-route.js';
import { advanceRiderSpeed } from './simulator.js';

const STAND_ABOVE_PCT = 8;
const SIT_BELOW_PCT = 7;
const TRAINER_GRADE_STEP = 1; // Largest change of trainer grade per second, in percent

export class WorldRide {
  constructor(routeId = DEFAULT_ROUTE_ID) {
    this.nav = new RideNavigator(routeId);
    this._reset();
  }

  _reset() {
    this.speedMps = 0;
    this.trainerGradePct = this.nav.position.gradePct;
    this._standing = false;
  }

  restart(routeId = this.nav.presetId) {
    this.nav.start(routeId);
    this._reset();
  }

  /** Rides one step. The returned speed is the average, so speed × time equals the distance. */
  tick({ watts, weightKg, dtSeconds = 1 }) {
    const parts = 10;
    let metres = 0;
    for (let i = 0; i < parts; i++) {
      const before = this.speedMps;
      this.speedMps = advanceRiderSpeed(before, {
        watts,
        weightKg,
        gradePct: this.nav.position.gradePct,
        dtSeconds: dtSeconds / parts,
      });
      const step = ((before + this.speedMps) / 2) * (dtSeconds / parts);
      this.nav.advance(step);
      metres += step;
    }
    const gradePct = this.nav.position.gradePct;
    const limit = TRAINER_GRADE_STEP * dtSeconds;
    this.trainerGradePct += Math.max(-limit, Math.min(limit, gradePct - this.trainerGradePct));
    return { speedKmh: (metres / dtSeconds) * 3.6, gradePct };
  }

  /** Whether the rider is out of the saddle: above 8 %, until it eases below 7 %. */
  standsUp({ gradePct, cadenceRpm }) {
    if (!(cadenceRpm > 0) || gradePct < SIT_BELOW_PCT) this._standing = false;
    else if (gradePct > STAND_ABOVE_PCT) this._standing = true;
    return this._standing;
  }
}
