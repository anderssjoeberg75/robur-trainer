/**
 * Shared 3D world geometry, road network (145.3 km / 10 interconnected roads),
 * spline sampler, and procedural Nordic terrain heightfield for Nordmarken 3D.
 */

export const WORLD_W = 820;
export const WORLD_H = 420;
export const ELEV_SCALE = 0.088; // 1 860 m -> ~163.7 3D units (dramatic realistic alpine relief)

export function mapToWorldXZ(mx, my) {
  return {
    x: mx - 410,
    z: (my - 141) * 1.42,
  };
}

export function elevToY(elevM) {
  return elevM * ELEV_SCALE;
}

const ALPE_PTS = [
  [628, 144, 740, 'Fjällkorset · Kurva 21'],
  [656, 142, 808, 'Kurva 20'],
  [646, 133, 875, 'Kurva 19'],
  [676, 130, 942, 'Kurva 18'],
  [662, 121, 1006, 'Kurva 17'],
  [692, 118, 1068, 'Kurva 16 (Fjällgården)'],
  [676, 109, 1126, 'Kurva 15'],
  [708, 106, 1182, 'Kurva 14'],
  [688, 97, 1236, 'Kurva 13'],
  [722, 94, 1292, 'Kurva 12'],
  [700, 86, 1344, 'Kurva 11'],
  [734, 82, 1396, 'Kurva 10'],
  [712, 75, 1446, 'Kurva 9'],
  [746, 71, 1498, 'Kurva 8'],
  [722, 64, 1542, 'Kurva 7 (Fjällbyn)'],
  [756, 61, 1584, 'Kurva 6'],
  [730, 54, 1632, 'Kurva 5'],
  [764, 51, 1684, 'Kurva 4'],
  [738, 46, 1738, 'Kurva 3'],
  [766, 43, 1794, 'Kurva 2'],
  [746, 40, 1834, 'Kurva 1'],
  [754, 38, 1860, 'Mål · Stortoppen 1 860 m'],
];

export const NORDMARKEN_ROUTES = [
  {
    id: 'r1',
    name: '1. Fjordvägen (Kustvägen)',
    km: 18.0,
    gain: 155,
    maxGrade: 4,
    color: '#10b981',
    smooth: true,
    desc: 'Snabb kustväg på fast mark längs västra fjorden från Norra Viken via Hamnbyn till Startbyn.',
    pts: [
      [302, 84, 26, 'Norra Viken'],
      [252, 58, 34],
      [190, 42, 22],
      [142, 36, 14],
      [114, 52, 10, 'Hamnbyn'],
      [108, 86, 18],
      [118, 122, 22, 'Kustkorset'],
      [138, 152, 16],
      [158, 174, 14, 'Älvutloppet'],
      [186, 186, 16],
      [220, 194, 16, 'Startbyn'],
    ],
  },
  {
    id: 'r9',
    name: '2. Västerhalvön & Fyren (Kustudden)',
    km: 11.0,
    gain: 85,
    maxGrade: 4,
    color: '#10b981',
    smooth: true,
    desc: 'Naturskön kusthalvö på fast mark med tallskog, klippor och fyren längst ut på Kap Nordmark.',
    pts: [
      [118, 122, 22, 'Kustkorset'],
      [88, 134, 18],
      [62, 158, 16, 'Västerudden'],
      [58, 192, 24, 'Kap Nordmark (Fyren)'],
      [84, 224, 20],
      [126, 222, 18, 'Södra Viken'],
      [158, 198, 16],
      [158, 174, 14, 'Älvutloppet'],
    ],
  },
  {
    id: 'r2',
    name: '3. Sjöstrandsleden (Nordmarkssjön)',
    km: 12.0,
    gain: 120,
    maxGrade: 4,
    color: '#10b981',
    smooth: true,
    desc: 'Följer norra och östra stranden av Nordmarkssjön genom björk- och tallskog.',
    pts: [
      [220, 194, 16, 'Startbyn'],
      [270, 190, 22],
      [312, 178, 28],
      [336, 154, 32, 'Älvmynningen'],
      [342, 122, 42],
      [326, 98, 36],
      [302, 84, 26, 'Norra Viken'],
    ],
  },
  {
    id: 'r3',
    name: '4. Dalvägen (Rullande småbackar)',
    km: 18.5,
    gain: 345,
    maxGrade: 7,
    color: '#f59e0b',
    smooth: true,
    desc: 'Slingrig landsväg genom södra dalgången med täta 1–2 km backar och öppna gårdar.',
    pts: [
      [220, 194, 16, 'Startbyn'],
      [266, 226, 48],
      [316, 244, 84],
      [370, 234, 56],
      [422, 250, 118, 'Dalbacken'],
      [480, 240, 94],
      [532, 226, 142, 'Södra Dalen'],
      [512, 192, 112],
      [474, 166, 86, 'Älvbron'],
    ],
  },
  {
    id: 'r10',
    name: '5. Bäckleden (Snabb dalgenväg)',
    km: 5.0,
    gain: 45,
    maxGrade: 3,
    color: '#10b981',
    smooth: true,
    desc: 'Snabb förbindelse längs Nordmarksälven mellan Sjöstrandsleden och Älvbron.',
    pts: [
      [336, 154, 32, 'Älvmynningen'],
      [368, 158, 42],
      [416, 168, 62],
      [474, 166, 86, 'Älvbron'],
    ],
  },
  {
    id: 'r4',
    name: '6. Skogsåsen (Skogsbackar)',
    km: 15.0,
    gain: 380,
    maxGrade: 8,
    color: '#f59e0b',
    smooth: true,
    desc: 'Kupert skogsparti över norra åsarna mellan Norra Viken och Älvbron.',
    pts: [
      [302, 84, 26, 'Norra Viken'],
      [352, 64, 96],
      [402, 52, 168],
      [454, 66, 225],
      [504, 84, 268, 'Skogsåsen (Topp)'],
      [532, 112, 214],
      [504, 140, 145],
      [474, 166, 86, 'Älvbron'],
    ],
  },
  {
    id: 'r5',
    name: '7. Älvdalspasset (Kat. 2)',
    km: 12.0,
    gain: 490,
    maxGrade: 10,
    color: '#ef4444',
    smooth: true,
    desc: 'Stadig kategori 2-klättring längs Nordmarksälven och vattenfallet upp till Fjällkorset.',
    pts: [
      [474, 166, 86, 'Älvbron'],
      [512, 158, 175],
      [548, 150, 295, 'Vattenfallet'],
      [578, 158, 420],
      [604, 152, 575],
      [628, 144, 740, 'Fjällkorset'],
    ],
  },
  {
    id: 'r6',
    name: '8. Kalfjällsvägen (Stortoppen → Högryggen → Skogsåsen)',
    km: 29.5,
    gain: 60,
    maxGrade: 7,
    color: '#f59e0b',
    smooth: true,
    desc: 'Lång 29,5 km alpenedfart (-5,4 % snitt) från 1 860 m förbi Fjällsjön och Högryggen ner till Skogsåsen.',
    pts: [
      [754, 38, 1860, 'Stortoppen (Topp)'],
      [726, 28, 1730, 'Östra Kammen'],
      [694, 36, 1590, 'Toppkammen'],
      [668, 26, 1450, 'Alpsvängen'],
      [636, 36, 1320, 'Kalfjällspasset'],
      [616, 44, 1220, 'Fjällsjön'],
      [598, 36, 1280, 'Högryggen (motlut)'],
      [568, 26, 1140, 'Norra Heden'],
      [534, 36, 980, 'Vindbacken'],
      [556, 52, 830, 'Fjällbjörken'],
      [518, 46, 680, 'Utsiktskurvan'],
      [488, 54, 540, 'Trädgränsen'],
      [526, 68, 410, 'Tallserpentinen'],
      [504, 84, 268, 'Skogsåsen (Korsning)'],
    ],
  },
  {
    id: 'r7',
    name: '9. Stortoppen (HC, 21 kurvor)',
    km: 13.8,
    gain: 1120,
    maxGrade: 13,
    color: '#ef4444',
    smooth: false,
    desc: 'Nordisk klassikerstigning: 13,8 km, +1 120 hm (8,1 % snitt) och 21 numrerade hårnålskurvor (21 → 1) via Fjällgården och Fjällbyn upp till 1 860 m.',
    pts: ALPE_PTS,
  },
  {
    id: 'r8',
    name: '10. Södra Passvägen & Klipptunneln',
    km: 10.5,
    gain: 280,
    maxGrade: 9,
    color: '#ef4444',
    smooth: true,
    desc: 'Slingrig sydlig bergsväg genom klipptunnel från Fjällkorset ner mot Dalvägen.',
    pts: [
      [628, 144, 740, 'Fjällkorset'],
      [652, 174, 615],
      [636, 204, 465, 'Klipptunneln'],
      [598, 224, 310],
      [566, 238, 215],
      [532, 226, 142, 'Södra Dalen'],
    ],
  },
];

export const NORDMARKEN_TOTAL_KM = Number(
  NORDMARKEN_ROUTES.reduce((s, r) => s + r.km, 0).toFixed(1)
);

/** Scenic highland, forest, and valley lakes/tarns (in addition to sea-level Nordmarkssjön). */
export const NORDMARKEN_LAKES = [
  { id: 'skogstjarn', name: 'Skogstjärnen', mx: 422, my: 98, rx: 32, rz: 20, color: 0x0369a1 },
  { id: 'dalsjon', name: 'Dalsjön', mx: 392, my: 202, rx: 38, rz: 22, color: 0x0284c7 },
  { id: 'fjallsjon', name: 'Fjällsjön (1 220 m)', mx: 608, my: 50, rx: 22, rz: 14, color: 0x0ea5e9 },
  { id: 'glaciartjarn', name: 'Glaciärtjärnen', mx: 676, my: 186, rx: 24, rz: 15, color: 0x06b6d4 },
];

/** Flowing rivers and alpine streams in map coordinates [mx, my]. */
export const NORDMARKEN_RIVERS = [
  {
    id: 'nordmarksalven',
    name: 'Nordmarksälven',
    width: 6.2,
    color: 0x0284c7,
    pts: [[618, 140], [574, 154], [526, 152], [474, 166], [422, 162], [368, 152], [318, 146]],
  },
  {
    id: 'alvutloppet',
    name: 'Älvutloppet',
    width: 6.5,
    color: 0x0369a1,
    pts: [[196, 146], [176, 160], [158, 174], [134, 186], [108, 198]],
  },
  {
    id: 'fjallbacken',
    name: 'Fjällbäcken',
    width: 3.4,
    color: 0x0ea5e9,
    pts: [[608, 56], [596, 84], [586, 114], [574, 154]],
  },
  {
    id: 'skogsbacken',
    name: 'Skogsbäcken',
    width: 3.6,
    color: 0x0284c7,
    pts: [[422, 98], [386, 112], [352, 122], [318, 128]],
  },
  {
    id: 'dalan',
    name: 'Dalån',
    width: 4.2,
    color: 0x0284c7,
    pts: [[554, 212], [488, 208], [434, 204], [392, 202], [342, 186], [296, 170]],
  },
];

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Samples a point along any Nordmarken road at `distKm` (clamped to [0, road.km]).
 * Returns 3D world coords { x, y, z }, unit forward tangent { tx, ty, tz }, elevM, gradePct, label.
 */
export function sampleRoad3D(road, distKm) {
  const pts = road.pts;
  const nSegs = pts.length - 1;
  const clampedKm = Math.max(0, Math.min(road.km, Number(distKm) || 0));
  const segKm = road.km / nSegs;
  const exactIdx = clampedKm / segKm;
  const i = Math.min(nSegs - 1, Math.floor(exactIdx));
  const t = Math.max(0, Math.min(1, exactIdx - i));

  const p0 = pts[Math.max(0, i - 1)];
  const p1 = pts[i];
  const p2 = pts[Math.min(nSegs, i + 1)];
  const p3 = pts[Math.min(nSegs, i + 2)];

  const interp = (idx, u) =>
    road.smooth
      ? catmull(p0[idx], p1[idx], p2[idx], p3[idx], u)
      : p1[idx] + (p2[idx] - p1[idx]) * u;

  const mx = interp(0, t);
  const my = interp(1, t);
  const elevM = Math.max(2, interp(2, t));
  const { x, z } = mapToWorldXZ(mx, my);
  const y = elevToY(elevM);

  // Tangent via small finite difference
  const eps = 0.02;
  const tA = Math.max(0, t - eps);
  const tB = Math.min(1, t + eps);
  const wA = mapToWorldXZ(interp(0, tA), interp(1, tA));
  const wB = mapToWorldXZ(interp(0, tB), interp(1, tB));
  const eA = interp(2, tA);
  const eB = interp(2, tB);
  const dx = wB.x - wA.x;
  const dz = wB.z - wA.z;
  const dy = elevToY(eB) - elevToY(eA);
  const len = Math.hypot(dx, dy, dz) || 1;

  const gradePct = ((p2[2] - p1[2]) / (segKm * 1000)) * 100;
  const label = p1[3] || p2[3] || '';

  return {
    x,
    y,
    z,
    tx: dx / len,
    ty: dy / len,
    tz: dz / len,
    elevM,
    gradePct,
    label,
  };
}

// Deterministic 2D value noise + fBm for natural Nordic ridges & hills
export function hash2(ix, iz) {
  let h = Math.imul(ix, 374761393) + Math.imul(iz, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function noise2(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  let u = x - ix;
  let v = z - iz;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 2 - 1;
}

export function fbm(x, z, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise2(x, z);
    x = x * 2.02 + 13.7;
    z = z * 2.02 + 7.1;
    amp *= 0.5;
  }
  return sum;
}

function gaussian(x, z, cx, cz, rx, rz, amp) {
  const dx = (x - cx) / rx;
  const dz = (z - cz) / rz;
  return amp * Math.exp(-(dx * dx + dz * dz));
}

/**
 * Base procedural terrain height in 3D world units at (x, z).
 * Sea level is y = 0 (fjord & Nordmarkssjön sit below 0).
 */
export function terrainHeightAt(x, z) {
  // 1. Base coastal plain & rolling Nordic terrain
  const nLarge = fbm(x / 115, z / 115, 4);
  const nDetail = fbm(x / 36 + 5, z / 36 - 3, 3);
  let h = 2.4 + nLarge * 5.0 + nDetail * 1.6;

  // 2. Foothills & forest ridges (Skogsåsen north, Dalvägen south)
  const skog = mapToWorldXZ(440, 74);
  h += gaussian(x, z, skog.x, skog.z, 105, 58, 22 + nDetail * 4);
  const dal = mapToWorldXZ(465, 232);
  h += gaussian(x, z, dal.x, dal.z, 110, 56, 14 + nDetail * 3);

  // 3. Highland plateau & Högryggen ridge (600-1300 m)
  const hog = mapToWorldXZ(605, 42);
  h += gaussian(x, z, hog.x, hog.z, 95, 55, 108 + Math.abs(nLarge) * 18);
  const fjall = mapToWorldXZ(630, 138);
  h += gaussian(x, z, fjall.x, fjall.z, 88, 72, 64 + nDetail * 6);

  // 4. Stortoppen Alpine Massif (1 860 m -> ~164 3D units) with ridged peaks
  const peak = mapToWorldXZ(756, 40);
  const ridgeNoise = 1 - Math.abs(fbm(x / 52 + 2, z / 52 + 9, 4));
  h += gaussian(x, z, peak.x, peak.z, 118, 96, 152 + ridgeNoise * 26);
  // Secondary dramatic peak east-south-east
  const peak2 = mapToWorldXZ(790, 128);
  h += gaussian(x, z, peak2.x, peak2.z, 72, 74, 96 + ridgeNoise * 16);

  // 5. Carve western Fjord sea (west of the mainland & Västerhalvön peninsula)
  const pen = mapToWorldXZ(102, 182);
  const peninsulaBoost = gaussian(x, z, pen.x, pen.z, 76, 86, 11.5);
  const fjordEdgeX = -325 + Math.sin(z / 58) * 22 + (z < -20 ? 18 : 0);
  if (x < fjordEdgeX + 28) {
    const t = Math.max(0, Math.min(1, (fjordEdgeX + 28 - x) / 38));
    h = h * (1 - t) + -5.5 * t;
  }
  h += peninsulaBoost;
  // Keep deep fjord water far west of the lighthouse cape
  if (x < -368 + Math.sin(z / 45) * 14) {
    const t = Math.max(0, Math.min(1, (-368 + Math.sin(z / 45) * 14 - x) / 22));
    h = h * (1 - t) + -6.0 * t;
  }

  // 6. Carve central glacial lake (Nordmarkssjön) below sea level
  const lake = mapToWorldXZ(254, 132);
  const ldx = (x - lake.x) / 68;
  const ldz = (z - lake.z) / 56;
  const lakeR = Math.hypot(ldx, ldz) + nDetail * 0.12;
  if (lakeR < 1.15) {
    const t = Math.max(0, Math.min(1, (1.15 - lakeR) / 0.35));
    h = h * (1 - t) + -4.2 * t;
  }

  return h;
}

/**
 * Ensures a building footprint of radius `halfSpan` never overlaps any roadbed
 * or sits in water. If (x, z) is too close to a road, searches nearby radial
 * offsets to find the closest dry, road-free position (or returns null).
 */
export function findClearBuildingPosition(x, z, halfSpan, roadPoints, roadHalfMargin = 6.5) {
  const minClearance = halfSpan + roadHalfMargin;
  const distToRoads = (cx, cz) => {
    let best = Infinity;
    for (const p of roadPoints) {
      const d = Math.hypot(cx - p.x, cz - p.z);
      if (d < best) best = d;
    }
    return best;
  };

  if (distToRoads(x, z) >= minClearance && terrainHeightAt(x, z) > 0.3) {
    return { x, z };
  }

  for (let r = minClearance; r <= minClearance + 22; r += 3) {
    for (let step = 0; step < 12; step++) {
      const a = (step / 12) * Math.PI * 2;
      const cx = x + Math.cos(a) * r;
      const cz = z + Math.sin(a) * r;
      if (terrainHeightAt(cx, cz) > 0.3 && distToRoads(cx, cz) >= minClearance) {
        return { x: cx, z: cz };
      }
    }
  }
  return null;
}
