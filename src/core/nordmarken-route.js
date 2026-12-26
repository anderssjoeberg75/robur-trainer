/**
 * The Nordmarken roads as something to ride: a junction graph in real metres, a rider
 * position that moves along it, and the choice of road at each junction. No rendering here.
 */
import {
  ELEV_SCALE,
  NORDMARKEN_ROUTES,
  mapToWorldXZ,
  sampleRoad3D,
} from './nordmarken-data.js';

/** Metres per map unit. Chosen so that ground passes at roughly the rider's real speed. */
export const METRES_PER_UNIT = 40;
/** Heights are drawn slightly taller than life, because most roads are drawn a bit long. */
export const HEIGHT_FACTOR = 1.15;
export const MAP_HEIGHT_TO_M = HEIGHT_FACTOR / ELEV_SCALE;
export const JUNCTION_NOTICE_M = 500;

const STEP_M = 4; // Spacing of the stored centre line
const HAIRPIN_RADIUS_M = 18;
const GRADE_WINDOW_M = 80;
const SPEED_RAMP_M = 400;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const pointKey = (p) => `${p[0]},${p[1]}`;
const placeName = (label) => label.replace(/\s*[(·].*$/, '').trim();

/* ---------- Junction graph ---------- */

// A junction is a control point shared by two roads, also when it is in the middle of one of them
const roadsAtPoint = new Map();
for (const road of NORDMARKEN_ROUTES) {
  for (const p of road.pts) {
    const roads = roadsAtPoint.get(pointKey(p)) || new Set();
    roadsAtPoint.set(pointKey(p), roads.add(road.id));
  }
}

export const NODES = [];
const nodeByPoint = new Map();

function nodeFor(p) {
  const key = pointKey(p);
  if (!nodeByPoint.has(key)) {
    const { x, z } = mapToWorldXZ(p[0], p[1]);
    // The roads name the same junction differently: the shortest name is the plain one
    const names = NORDMARKEN_ROUTES.flatMap((r) => r.pts)
      .filter((q) => pointKey(q) === key && q[3])
      .map((q) => placeName(q[3]))
      .filter((n) => n && n !== 'Mål');
    names.sort((a, b) => a.length - b.length);
    const node = {
      id: NODES.length,
      name: names[0] || '',
      x: x * METRES_PER_UNIT,
      z: z * METRES_PER_UNIT,
      elevM: p[2],
    };
    NODES.push(node);
    nodeByPoint.set(key, node);
  }
  return nodeByPoint.get(key);
}

/** Straight lines between corners, with each corner replaced by an arc of the given radius. */
function filletCorners(corners, radius) {
  const out = [corners[0]];
  for (let i = 1; i < corners.length - 1; i++) {
    const c = corners[i];
    const away = (q) => {
      const len = Math.hypot(q.x - c.x, q.z - c.z);
      return { x: (q.x - c.x) / len, z: (q.z - c.z) / len, len };
    };
    const u = away(corners[i - 1]);
    const v = away(corners[i + 1]);
    const half = Math.acos(clamp(u.x * v.x + u.z * v.z, -1, 1)) / 2;
    if (half > 1.5) {
      out.push(c); // Practically straight on
      continue;
    }
    const cut = Math.min(radius / Math.tan(half), u.len * 0.45, v.len * 0.45);
    const r = cut * Math.tan(half);
    const mid = { x: u.x + v.x, z: u.z + v.z };
    const midLen = Math.hypot(mid.x, mid.z);
    const toCentre = Math.hypot(cut, r) / midLen;
    const centre = { x: c.x + mid.x * toCentre, z: c.z + mid.z * toCentre };
    const start = Math.atan2(c.x + u.x * cut - centre.x, c.z + u.z * cut - centre.z);
    const end = Math.atan2(c.x + v.x * cut - centre.x, c.z + v.z * cut - centre.z);
    const sweep = Math.atan2(Math.sin(end - start), Math.cos(end - start));
    const n = Math.max(4, Math.ceil(Math.abs(sweep) / 0.12));
    for (let k = 0; k <= n; k++) {
      const a = start + (sweep * k) / n;
      out.push({ x: centre.x + Math.sin(a) * r, z: centre.z + Math.cos(a) * r });
    }
  }
  out.push(corners.at(-1));
  return out;
}

/** Points with even spacing along a line, first and last included. */
function resample(points, step) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z));
  }
  const total = cum.at(-1);
  const n = Math.max(2, Math.round(total / step));
  const out = [];
  let k = 0;
  for (let i = 0; i <= n; i++) {
    const want = (i / n) * total;
    while (k < cum.length - 2 && cum[k + 1] < want) k++;
    const t = clamp((want - cum[k]) / (cum[k + 1] - cum[k] || 1), 0, 1);
    out.push({
      x: lerp(points[k].x, points[k + 1].x, t),
      z: lerp(points[k].z, points[k + 1].z, t),
    });
  }
  return { points: out, length: total };
}

function buildSection(road, from, to, index) {
  const segKm = road.km / (road.pts.length - 1);
  const kmStart = from * segKm;
  const lengthM = (to - from) * segKm * 1000;
  let raw = [];
  if (road.smooth) {
    const steps = (to - from) * 120;
    for (let i = 0; i <= steps; i++) {
      const p = sampleRoad3D(road, kmStart + ((i / steps) * lengthM) / 1000);
      raw.push({ x: p.x * METRES_PER_UNIT, z: p.z * METRES_PER_UNIT });
    }
  } else {
    // Stortoppen is drawn with sharp corners on the map: a real hairpin has a radius
    raw = filletCorners(
      road.pts.slice(from, to + 1).map((p) => {
        const { x, z } = mapToWorldXZ(p[0], p[1]);
        return { x: x * METRES_PER_UNIT, z: z * METRES_PER_UNIT };
      }),
      HAIRPIN_RADIUS_M
    );
  }
  const line = resample(raw, STEP_M);

  const section = {
    id: `${road.id}-${index}`,
    roadId: road.id,
    name: road.name.replace(/^\d+\.\s*/, '').replace(/\s*\(.*$/, ''),
    from: nodeFor(road.pts[from]).id,
    to: nodeFor(road.pts[to]).id,
    lengthM,
    kmStart,
    road,
    line: line.points,
    drawnM: line.length,
    bends: [],
  };
  if (road.id === 'r7') {
    // The bend is where the drawn line passes closest to its corner on the map
    for (let i = 0; i < 21; i++) {
      const c = mapToWorldXZ(road.pts[i][0], road.pts[i][1]);
      let best = 0;
      let bestD = Infinity;
      section.line.forEach((p, k) => {
        const d = Math.hypot(p.x - c.x * METRES_PER_UNIT, p.z - c.z * METRES_PER_UNIT);
        if (d < bestD) [best, bestD] = [k, d];
      });
      section.bends.push({ number: 21 - i, drawnAt: (best / (section.line.length - 1)) * line.length });
    }
  }
  return section;
}

export const SECTIONS = NORDMARKEN_ROUTES.flatMap((road) => {
  const last = road.pts.length - 1;
  const cuts = road.pts
    .map((p, i) => (i === 0 || i === last || roadsAtPoint.get(pointKey(p)).size > 1 ? i : -1))
    .filter((i) => i >= 0);
  return cuts.slice(1).map((to, k) => buildSection(road, cuts[k], to, k));
});

/**
 * The map's roads are not drawn exactly as long as their stated kilometres. Each junction gets
 * one drawn-metres-per-ridden-metre value and each road eases between them, so the ground never
 * suddenly changes pace under the rider.
 */
for (const node of NODES) {
  const near = SECTIONS.filter((s) => s.from === node.id || s.to === node.id);
  node.pace = near.reduce((sum, s) => sum + s.drawnM / s.lengthM, 0) / near.length;
}
for (const s of SECTIONS) {
  const ramp = Math.min(SPEED_RAMP_M, s.lengthM / 4);
  const p0 = NODES[s.from].pace;
  const p1 = NODES[s.to].pace;
  s.pace = { ramp, p0, p1, mid: (s.drawnM - (ramp * (p0 + p1)) / 2) / (s.lengthM - ramp) };
}

/** Ridden metres to drawn metres along a section. */
function drawnDistance(s, distM) {
  const { ramp, p0, p1, mid } = s.pace;
  const d = clamp(distM, 0, s.lengthM);
  const rampSum = (len, a, b) => a * len + ((b - a) * len * len) / (2 * ramp);
  if (d < ramp) return rampSum(d, p0, mid);
  const start = rampSum(ramp, p0, mid);
  if (d <= s.lengthM - ramp) return start + (d - ramp) * mid;
  return start + (s.lengthM - 2 * ramp) * mid + rampSum(d - (s.lengthM - ramp), mid, p1);
}

/** Drawn metres back to ridden metres. */
export function riddenDistance(s, drawnM) {
  let lo = 0;
  let hi = s.lengthM;
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (drawnDistance(s, m) < drawnM) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}

for (const s of SECTIONS) for (const b of s.bends) b.distM = riddenDistance(s, b.drawnAt);

function elevationAt(s, distM) {
  return sampleRoad3D(s.road, s.kmStart + clamp(distM, 0, s.lengthM) / 1000).elevM;
}

/** Position on a section, ridden from its start: metres, unit direction, height and grade. */
/** The picture is level around junctions, also where the road up to them is steep. */
function levelledAtEnds(s, drawn, y) {
  const [node, near] =
    drawn * 2 < s.drawnM ? [NODES[s.from], drawn] : [NODES[s.to], s.drawnM - drawn];
  const t = clamp((near - 8) / 52, 0, 1);
  return lerp(node.elevM * HEIGHT_FACTOR, y, t * t * (3 - 2 * t));
}

export function sampleSection(s, distM) {
  const d = clamp(distM, 0, s.lengthM);
  const n = s.line.length - 1;
  const drawn = drawnDistance(s, d);
  const at = clamp((drawn / s.drawnM) * n, 0, n);
  const i = Math.min(n - 1, Math.floor(at));
  const t = at - i;
  const a = s.line[i];
  const b = s.line[i + 1];

  const dirAt = (k) => {
    const p = s.line[Math.max(0, k - 1)];
    const q = s.line[Math.min(n, k + 1)];
    const len = Math.hypot(q.x - p.x, q.z - p.z) || 1;
    return [(q.x - p.x) / len, (q.z - p.z) / len];
  };
  const [ax, az] = dirAt(i);
  const [bx, bz] = dirAt(i + 1);
  const tx = lerp(ax, bx, t);
  const tz = lerp(az, bz, t);
  const len = Math.hypot(tx, tz) || 1;

  const lo = Math.max(0, d - GRADE_WINDOW_M);
  const hi = Math.min(s.lengthM, d + GRADE_WINDOW_M);
  const elevM = elevationAt(s, d);
  return {
    x: lerp(a.x, b.x, t),
    y: levelledAtEnds(s, drawn, elevM * HEIGHT_FACTOR),
    z: lerp(a.z, b.z, t),
    tx: tx / len,
    tz: tz / len,
    elevM,
    gradePct: ((elevationAt(s, hi) - elevationAt(s, lo)) / (hi - lo)) * 100,
  };
}

/* ---------- Routes to choose before the start ---------- */

const NORMALISE = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function exitsFrom(nodeId, exceptSectionId) {
  return SECTIONS.filter((s) => s.id !== exceptSectionId && (s.from === nodeId || s.to === nodeId))
    .map((section) => ({ section, dir: section.from === nodeId ? 1 : -1 }));
}

const farEnd = ({ section, dir }) => (dir > 0 ? section.to : section.from);
const nearEnd = ({ section, dir }) => (dir > 0 ? section.from : section.to);

const nodeId = (name) => {
  const node = NODES.find((n) => n.name === name);
  if (!node) throw new Error(`Okänd plats: ${name}`);
  return node.id;
};

/** Legs through the named junctions; "roadId:place" picks a road when two lead there. */
function legsVia(...places) {
  const legs = [];
  for (let i = 1; i < places.length; i++) {
    const [roadId, to] = places[i].includes(':') ? places[i].split(':') : [null, places[i]];
    const from = nodeId(places[i - 1].split(':').at(-1));
    const leg = exitsFrom(from).find(
      (e) => farEnd(e) === nodeId(to) && (!roadId || e.section.roadId === roadId)
    );
    if (!leg) throw new Error(`Ingen väg från ${places[i - 1]} till ${to}`);
    legs.push(leg);
  }
  return legs;
}

const TOURS = [
  {
    id: 'alpe-tur',
    name: "Stortoppen — Alpe d'Huez och nedfarten på Kalfjällsvägen",
    legs: legsVia('Fjällkorset', 'Stortoppen', 'r6:Skogsåsen'),
  },
  {
    id: 'kustrundan',
    name: 'Kustrundan: fjorden, fyren och Startbyn',
    legs: legsVia('Norra Viken', 'Kustkorset', 'r9:Älvutloppet', 'Startbyn', 'Älvmynningen', 'Norra Viken'),
  },
  {
    id: 'dalrundan',
    name: 'Dalrundan: gårdarna, Älvbron och Bäckleden',
    legs: legsVia('Startbyn', 'Södra Dalen', 'Älvbron', 'Älvmynningen', 'Startbyn'),
  },
  {
    id: 'kungsetappen',
    name: 'Kungsetappen: Startbyn till Stortoppen',
    legs: legsVia('Startbyn', 'Älvmynningen', 'Älvbron', 'Fjällkorset', 'Stortoppen', 'r6:Skogsåsen'),
  },
];

export const ROUTE_PRESETS = [
  ...TOURS.map((t) => ({ ...t, kind: 'tour' })),
  ...NORDMARKEN_ROUTES.map((r) => ({
    id: r.id,
    name: r.name.replace(/^\d+\.\s*/, ''),
    kind: 'road',
    legs: SECTIONS.filter((s) => s.roadId === r.id).map((section) => ({ section, dir: 1 })),
  })),
].map((p) => ({ ...p, km: p.legs.reduce((sum, l) => sum + l.section.lengthM, 0) / 1000 }));

export const DEFAULT_ROUTE_ID = 'alpe-tur';

/* ---------- The rider on the roads ---------- */

/** Rider position on the road graph. Distances are metres ridden since the start (odoM). */
export class RideNavigator {
  constructor(presetId = DEFAULT_ROUTE_ID) {
    this.start(presetId);
  }

  start(presetId) {
    const preset = ROUTE_PRESETS.find((p) => p.id === presetId) || ROUTE_PRESETS[0];
    this.presetId = preset.id;
    this.plan = preset.legs.slice(1);
    this._begin(preset.legs[0]);
  }

  /** Starts at the beginning of one section, ridden in the given direction. */
  startOn(section, dir = 1) {
    this.plan = [];
    this._begin({ section, dir });
  }

  _begin({ section, dir }) {
    this.odoM = 0;
    this.legs = [this._leg(section, dir, 0)];
    this._queueNext();
  }

  _leg(section, dir, startM) {
    return { section, dir, startM, endM: startM + section.lengthM, toNode: farEnd({ section, dir }) };
  }

  /** The leg being ridden; the last one in `legs` is the selected continuation. */
  get leg() {
    return this.legs.find((l) => this.odoM < l.endM) || this.legs.at(-1);
  }

  _headingInto(option) {
    const s = option.section;
    const p = sampleSection(s, option.dir > 0 ? 60 : s.lengthM - 60);
    const n = NODES[nearEnd(option)];
    return Math.atan2(p.x - n.x, p.z - n.z);
  }

  _queueNext() {
    const leg = this.legs.at(-1);
    const node = NODES[leg.toNode];
    const s = leg.section;
    const before = sampleSection(s, leg.dir > 0 ? s.lengthM - 60 : 60);
    const heading = Math.atan2(node.x - before.x, node.z - before.z);
    // Positive angle = left in this coordinate system (x east, z south)
    const options = exitsFrom(leg.toNode, s.id)
      .map((o) => ({ ...o, angle: NORMALISE(this._headingInto(o) - heading) }))
      .sort((a, b) => b.angle - a.angle);

    const planned = this.plan[0];
    let selected = options.findIndex((o) => o.section === planned?.section && o.dir === planned?.dir);
    if (selected < 0) {
      selected = options.reduce(
        (best, o, i) => (Math.abs(o.angle) < Math.abs(options[best].angle) ? i : best),
        0
      );
    }
    this.next = { node, options, selected };
    this._applySelection();
  }

  _applySelection() {
    const { options, selected } = this.next;
    const current = this._currentLast();
    this.legs = this.legs.filter((l) => l.endM <= current.endM);
    const o = options[selected];
    this.legs.push(this._leg(o.section, o.dir, current.endM));
  }

  /** The last leg that is not just a preview of the coming turn. */
  _currentLast() {
    return this.leg;
  }

  chooseTurn(index) {
    if (!this.next.options[index]) return;
    const planned = this.plan[0];
    this.next.selected = index;
    const o = this.next.options[index];
    // Leaving the planned route: from here on the rider decides
    if (planned && (o.section !== planned.section || o.dir !== planned.dir)) this.plan = [];
    this._applySelection();
  }

  stepTurn(delta) {
    this.chooseTurn(clamp(this.next.selected + delta, 0, this.next.options.length - 1));
  }

  advance(metres) {
    this.odoM += Math.max(0, Number(metres) || 0);
    while (this.odoM >= this.legs.at(-2).endM) {
      this.plan = this.plan.slice(1);
      this._queueFollowing();
    }
    // Keep one ridden leg so the camera behind the rider still has a road
    while (this.legs.length > 3) this.legs.shift();
  }

  _queueFollowing() {
    const entered = this.legs.at(-1);
    const odo = this.odoM;
    this.odoM = Math.min(odo, entered.startM); // The entered leg is "current" while its exit is set
    this._queueNext();
    this.odoM = odo;
  }

  /** Position at any distance near the rider, also behind them and through the next turn. */
  sampleAt(odoM) {
    const leg = this.legs.find((l) => odoM < l.endM) || this.legs.at(-1);
    const along = clamp(odoM - leg.startM, 0, leg.section.lengthM);
    if (leg.dir > 0) return sampleSection(leg.section, along);
    const p = sampleSection(leg.section, leg.section.lengthM - along);
    return { ...p, tx: -p.tx, tz: -p.tz, gradePct: -p.gradePct };
  }

  get position() {
    return this.sampleAt(this.odoM);
  }

  get roadName() {
    return this.leg.section.name;
  }

  /** The bend sign passed or coming up on Stortoppen, or null elsewhere. */
  get bend() {
    const { section, dir, startM } = this.leg;
    if (section.bends.length === 0) return null;
    const along = this.odoM - startM;
    const at = dir > 0 ? along : section.lengthM - along;
    const passed = section.bends.filter((b) => b.distM <= at + 1);
    return (passed.at(-1) || section.bends[0]).number;
  }

  /** The junction ahead when it is close and there is something to choose. */
  get junction() {
    const distanceM = this.leg.endM - this.odoM;
    const { node, options, selected } = this.next;
    if (options.length < 2 || distanceM > JUNCTION_NOTICE_M) return null;
    const turns = options.length === 2 ? ['left', 'right'] : ['left', 'straight', 'right'];
    return {
      name: node.name,
      distanceM,
      selected,
      options: options.map((o, i) => ({
        turn: turns[i],
        sectionId: o.section.id,
        road: o.section.name,
        towards: NODES[farEnd(o)].name,
        km: o.section.lengthM / 1000,
        climbM: NODES[farEnd(o)].elevM - node.elevM,
      })),
    };
  }
}
