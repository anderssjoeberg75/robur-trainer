/** Turns the 1 Hz ride into smooth movement for the picture. */

const lerp = (a, b, t) => a + (b - a) * t;

/** Follows the ride one second behind, at an even pace, and never ahead of it. */
export class SmoothRider {
  constructor() {
    this._jumpTo(0);
  }

  _jumpTo(odoM) {
    this.odoM = this._from = this._to = odoM;
    this.speedMps = 0;
  }

  step(dt, { odoM, tickAgeSec, running }) {
    if (odoM !== this._to) {
      this._from = this._to;
      this._to = odoM;
    }
    if (Math.abs(odoM - this.odoM) > 80) return this._jumpTo(odoM);
    const pace = this._to - this._from; // Metres during the latest second
    const target = this._from + pace * Math.min(1, Math.max(0, tickAgeSec));
    const wanted = running ? Math.max(0, pace + (target - this.odoM) * 0.5) : 0;
    this.speedMps = lerp(this.speedMps, wanted, 1 - Math.exp(-dt * (running ? 2.2 : 4)));
    this.odoM += this.speedMps * dt;
  }
}

/** Position on the road at `odoM`, also a little before the start of the ride. */
function onRoad(nav, odoM) {
  const first = nav.legs[0].startM;
  if (odoM >= first) return nav.sampleAt(odoM);
  const p = nav.sampleAt(first);
  const back = odoM - first;
  return { ...p, x: p.x + p.tx * back, z: p.z + p.tz * back };
}

/**
 * Pose of a wheel track: the road averaged over a few metres, so that the sharp corner where two
 * roads meet becomes a curve. `slope` is the drawn slope and `curve` the bend (1/m, + = left).
 */
export function pathPose(nav, odoM) {
  const reach = 6;
  const n = 6;
  const pts = [];
  for (let i = -n; i <= n; i++) pts.push(onRoad(nav, odoM + (i / n) * reach));
  const mean = (from, to) => {
    const part = pts.slice(from, to + 1);
    const sum = part.reduce((s, p) => ({ x: s.x + p.x, y: s.y + p.y, z: s.z + p.z }), { x: 0, y: 0, z: 0 });
    return { x: sum.x / part.length, y: sum.y / part.length, z: sum.z / part.length };
  };
  const here = mean(0, 2 * n);
  const back = mean(0, n);
  const front = mean(n, 2 * n);
  const dx = front.x - back.x;
  const dz = front.z - back.z;
  const len = Math.hypot(dx, dz) || 1;
  const mid = pts[n];
  const a = Math.atan2(pts[0].tx, pts[0].tz);
  const b = Math.atan2(pts[2 * n].tx, pts[2 * n].tz);
  const turn = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return {
    x: here.x,
    y: mid.y,
    z: here.z,
    tx: dx / len,
    tz: dz / len,
    slope: (front.y - back.y) / len,
    curve: turn / (2 * reach),
    gradePct: mid.gradePct,
    elevM: mid.elevM,
  };
}
