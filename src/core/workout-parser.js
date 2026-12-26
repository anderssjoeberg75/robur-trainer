/**
 * Hardened workout parser, power zone classifier, linear O(n) .zwo XML parser,
 * standalone custom workout builder, and RoburformaAI planned-session normalizer.
 */

export const POWER_ZONES = [
  { id: 'RECOVERY', index: 1, label: 'RECOVERY', svLabel: 'Återhämtning', maxPct: 0.55, color: '#64748b' },
  { id: 'ENDURANCE', index: 2, label: 'ENDURANCE', svLabel: 'Distans (Z2)', maxPct: 0.75, color: '#3b82f6' },
  { id: 'TEMPO', index: 3, label: 'TEMPO', svLabel: 'Tempo (Z3)', maxPct: 0.87, color: '#10b981' },
  { id: 'SWEET_SPOT', index: 4, label: 'SWEET SPOT', svLabel: 'Sweet Spot', maxPct: 0.94, color: '#22c55e' },
  { id: 'THRESHOLD', index: 5, label: 'THRESHOLD', svLabel: 'Tröskel (Z4)', maxPct: 1.05, color: '#f59e0b' },
  { id: 'VO2MAX', index: 6, label: 'VO2MAX', svLabel: 'VO2max (Z5)', maxPct: 1.20, color: '#f97316' },
  { id: 'ANAEROBIC', index: 7, label: 'ANAEROBIC', svLabel: 'Anaerob / Sprint', maxPct: Infinity, color: '#ef4444' },
];

const MAX_REPEATS = 100;
const MAX_BLOCKS = 1000;
const MIN_PCT_FTP = 0.2;
const MAX_PCT_FTP = 2.5;
const MIN_BLOCK_SEC = 5;
const MAX_BLOCK_SEC = 21600; // 6 hours
const MAX_ZWO_CHARS = 4_194_304;
const MAX_ZWO_POWER = 10; // ZWO power is a fraction of FTP; above this it must be % or watts

function randomHex8() {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function clampPct(value, fallback = 0.6) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_PCT_FTP, Math.max(MIN_PCT_FTP, n));
}

function assertValidRepeat(rawRepeat) {
  const n = Number(rawRepeat ?? 1);
  if (!Number.isFinite(n) || n < 1) return 1;
  if (n > MAX_REPEATS) {
    throw new Error(`För många repetitioner (max ${MAX_REPEATS}).`);
  }
  return Math.round(n);
}

function safeCodePointToChar(cp) {
  if (
    Number.isInteger(cp) &&
    cp > 0 &&
    cp <= 0x10ffff &&
    !(cp >= 0xd800 && cp <= 0xdfff)
  ) {
    return String.fromCodePoint(cp);
  }
  return '\uFFFD';
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_m, dec) => safeCodePointToChar(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => safeCodePointToChar(parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripXmlComments(text) {
  const src = String(text || '');
  let out = '';
  let pos = 0;
  for (;;) {
    const start = src.indexOf('<!--', pos);
    if (start === -1) return out + src.slice(pos);
    out += src.slice(pos, start);
    const end = src.indexOf('-->', start + 4);
    if (end === -1) return out;
    pos = end + 3;
  }
}

export function classifyPowerZone(pctFtp) {
  const pct = Number(pctFtp) || 0;
  for (const zone of POWER_ZONES) {
    if (pct <= zone.maxPct) return zone;
  }
  return POWER_ZONES[POWER_ZONES.length - 1];
}

export function isValidHrZones(zones) {
  if (!Array.isArray(zones) || zones.length !== 5) return false;
  for (let i = 0; i < 5; i++) {
    const z = zones[i];
    if (!z || typeof z !== 'object') return false;
    const lo = Number(z.min_bpm);
    const hi = Number(z.max_bpm);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return false;
    if (lo < 0 || hi > 260 || lo >= hi) return false;
    if (i > 0) {
      const prevLo = Number(zones[i - 1].min_bpm);
      const prevHi = Number(zones[i - 1].max_bpm);
      if (lo < prevLo || hi <= prevHi) return false;
    }
  }
  return true;
}

export function computeLocalHrZones(maxHr = 186, restingHr = 55) {
  const max = Math.max(110, Number(maxHr) || 186);
  const rest = Math.max(30, Math.min(max - 40, Number(restingHr) || 55));
  const reserve = max - rest;
  const bounds = [
    [0.50, 0.60],
    [0.60, 0.70],
    [0.70, 0.80],
    [0.80, 0.90],
    [0.90, 1.00],
  ];
  return bounds.map(([lo, hi], idx) => ({
    zone: idx + 1,
    name: `Z${idx + 1}`,
    min_bpm: Math.round(rest + reserve * lo),
    max_bpm: Math.round(rest + reserve * hi),
  }));
}

export function targetWattsAtBlockProgress(block, progress0to1, ftpWatts = 200) {
  if (!block || block.freeRide) return null;
  const clamped = Math.max(0, Math.min(1, Number(progress0to1) || 0));
  const pct = block.isRamp
    ? block.powerStartPct + (block.powerEndPct - block.powerStartPct) * clamped
    : block.powerStartPct;
  return Math.max(0, Math.round(pct * ftpWatts));
}

function parseAttrMap(attrStr) {
  const attrs = {};
  // The lookbehind keeps this linear: matching may only start at the beginning of a name (#63)
  const re = /(?<![A-Za-z0-9_:-])([A-Za-z0-9_:-]+)\s*=\s*["']([^"']*)["']/g;
  let match;
  while ((match = re.exec(attrStr)) !== null) {
    attrs[match[1].toLowerCase()] = match[2];
  }
  return attrs;
}

function extractXmlText(xml, tagName) {
  const open = new RegExp(`<${tagName}(?:\\s[^<>]*)?>`, 'i').exec(xml);
  if (!open || open[0].endsWith('/>')) return '';
  const start = open.index + open[0].length;
  const rest = xml.slice(start);
  const close = rest.search(new RegExp(`</${tagName}>`, 'i'));
  return close === -1 ? '' : rest.slice(0, close).trim();
}

function extractXmlLabel(xml, tagName) {
  const raw = extractXmlText(xml, tagName);
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return cdata ? cdata[1].trim() : decodeXmlEntities(raw);
}

export function finalizeWorkout({
  id,
  title,
  description = '',
  why = '',
  source = 'custom',
  scheduledDate = null,
  rawBlocks = [],
  warnings = [],
}) {
  if (rawBlocks.length > MAX_BLOCKS) {
    throw new Error(`Passet har för många block (max ${MAX_BLOCKS}).`);
  }

  let cursorSec = 0;
  const blocks = [];

  for (const b of rawBlocks) {
    const rawDur = Number(b.durationSec);
    const durationSec = Math.min(
      MAX_BLOCK_SEC,
      Math.max(MIN_BLOCK_SEC, Math.round(Number.isFinite(rawDur) ? rawDur : 60))
    );
    const startPct = clampPct(b.powerStartPct, 0.6);
    const endPct = clampPct(b.powerEndPct ?? startPct, startPct);
    const isRamp = Boolean(b.isRamp) || Math.abs(endPct - startPct) > 0.005;
    const avgPct = (startPct + endPct) / 2;
    const zone = classifyPowerZone(avgPct);
    blocks.push({
      index: blocks.length,
      type: b.type || 'steady',
      label: b.label || zone.svLabel,
      durationSec,
      startSec: cursorSec,
      endSec: cursorSec + durationSec,
      powerStartPct: startPct,
      powerEndPct: endPct,
      isRamp,
      freeRide: Boolean(b.freeRide),
      zoneId: zone.id,
      zoneColor: zone.color,
      groupTag: b.groupTag || null,
    });
    cursorSec += durationSec;
  }

  const totalDurationSec = cursorSec;
  let fourthPowerSum = 0;
  for (const b of blocks) {
    const midPct = b.freeRide ? 0.65 : (b.powerStartPct + b.powerEndPct) / 2;
    fourthPowerSum += Math.pow(midPct, 4) * b.durationSec;
  }
  const estimatedIf =
    totalDurationSec > 0 ? Math.pow(fourthPowerSum / totalDurationSec, 0.25) : 0.65;
  const estimatedTss =
    totalDurationSec > 0
      ? Math.round(((totalDurationSec * estimatedIf * estimatedIf) / 3600) * 100)
      : 0;

  const hasIntervalOn = blocks.some((b) => b.type === 'interval_on');
  const zoneDurations = {};
  for (const b of blocks) {
    if (b.type === 'warmup' || b.type === 'cooldown') continue;
    if (hasIntervalOn && (b.type === 'interval_off' || b.zoneId === 'RECOVERY')) continue;
    zoneDurations[b.zoneId] = (zoneDurations[b.zoneId] || 0) + b.durationSec;
  }
  const sortedZones = Object.entries(zoneDurations).sort((a, b) => b[1] - a[1]);
  const primaryZoneId =
    sortedZones.length > 0
      ? sortedZones[0][0]
      : blocks[0]?.zoneId || 'ENDURANCE';
  const primaryZone = POWER_ZONES.find((z) => z.id === primaryZoneId) || POWER_ZONES[1];

  return {
    id: id || `wo-${Date.now()}-${randomHex8()}`,
    title: title || 'Cykelpass',
    description,
    why,
    source,
    scheduledDate,
    totalDurationSec,
    estimatedIf: Number(estimatedIf.toFixed(2)),
    estimatedTss,
    primaryZoneId: primaryZone.id,
    primaryZoneLabel: primaryZone.label,
    primaryZoneColor: primaryZone.color,
    warnings: Array.isArray(warnings) ? warnings : [],
    blocks,
  };
}

export function buildCustomWorkout({
  id,
  title = 'Eget cykelpass',
  description = '',
  steps = [],
} = {}) {
  const rawBlocks = [];
  for (const s of steps) {
    const kind = String(s.kind || 'steady').toLowerCase();
    if (kind === 'intervals') {
      const repeat = assertValidRepeat(s.repeat ?? 3);
      const onSec = Math.max(10, Math.round(Number(s.onDurationSec ?? (s.onDurationMin || 3) * 60)));
      const offSec = Math.max(10, Math.round(Number(s.offDurationSec ?? (s.offDurationMin || 2) * 60)));
      const onPct = clampPct((Number(s.onPct) || 100) / 100, 1.0);
      const offPct = clampPct((Number(s.offPct) || 55) / 100, 0.55);
      for (let r = 1; r <= repeat; r++) {
        rawBlocks.push({
          type: 'interval_on',
          label: s.label ? `${s.label} ${r}/${repeat}` : `Intervall ${r}/${repeat}`,
          durationSec: onSec,
          powerStartPct: onPct,
          powerEndPct: onPct,
          groupTag: `${repeat}x`,
        });
        rawBlocks.push({
          type: 'interval_off',
          label: `Återhämtning ${r}/${repeat}`,
          durationSec: offSec,
          powerStartPct: offPct,
          powerEndPct: offPct,
          groupTag: `${repeat}x`,
        });
      }
    } else if (kind === 'warmup' || kind === 'cooldown' || kind === 'ramp') {
      const durSec = Math.max(
        30,
        Math.round(Number(s.durationSec ?? (s.durationMin || 10) * 60))
      );
      const p1 = clampPct((Number(s.startPct) || (kind === 'cooldown' ? 65 : 50)) / 100, 0.5);
      const p2 = clampPct((Number(s.endPct) || (kind === 'cooldown' ? 45 : 75)) / 100, 0.75);
      rawBlocks.push({
        type: kind,
        label:
          s.label ||
          (kind === 'warmup' ? 'Uppvärmning' : kind === 'cooldown' ? 'Nedvarvning' : 'Ramp'),
        durationSec: durSec,
        powerStartPct: p1,
        powerEndPct: p2,
        isRamp: true,
      });
    } else if (kind === 'freeride') {
      const durSec = Math.max(60, Math.round(Number(s.durationSec ?? (s.durationMin || 30) * 60)));
      rawBlocks.push({
        type: 'freeride',
        label: s.label || 'Fri körning',
        durationSec: durSec,
        powerStartPct: 0.65,
        powerEndPct: 0.65,
        freeRide: true,
      });
    } else {
      const durSec = Math.max(
        30,
        Math.round(Number(s.durationSec ?? (s.durationMin || 15) * 60))
      );
      const pct = clampPct((Number(s.startPct ?? s.pct) || 70) / 100, 0.7);
      rawBlocks.push({
        type: 'steady',
        label: s.label || classifyPowerZone(pct).svLabel,
        durationSec: durSec,
        powerStartPct: pct,
        powerEndPct: pct,
      });
    }
  }

  return finalizeWorkout({
    id,
    title,
    description,
    source: 'custom',
    rawBlocks:
      rawBlocks.length > 0
        ? rawBlocks
        : [{ type: 'steady', label: 'Distans', durationSec: 1800, powerStartPct: 0.7 }],
  });
}

const KNOWN_ZWO_BLOCK_TAGS = new Set([
  'warmup',
  'cooldown',
  'steadystate',
  'ramp',
  'intervalst',
  'freeride',
  'textevent',
]);

export function parseZwoWorkout(xmlString, { id, source = 'zwo' } = {}) {
  if (String(xmlString || '').length > MAX_ZWO_CHARS) {
    throw new Error('Filen är för stor (max 4 MB tillåtet).');
  }
  // 1. Strip XML comments in linear O(n) time (#26, #55)
  const xml = stripXmlComments(xmlString);
  const title = extractXmlLabel(xml, 'name') || 'Importerat ZWO-pass';
  const description = extractXmlLabel(xml, 'description') || '';
  const workoutBody = extractXmlText(xml, 'workout');

  if (!workoutBody) {
    throw new Error('Filen innehåller inget giltigt träningspass.');
  }
  if (extractXmlText(xml, 'durationType').toLowerCase() === 'distance') {
    throw new Error('Passet är angivet i meter, inte tid, och kan inte köras på trainern.');
  }

  const warnings = [];
  if (extractXmlText(xml, 'sportType').toLowerCase() === 'run') {
    warnings.push('Filen är ett löppass. Effekten är räknad mot din FTP på cykel.');
  }
  // Match start/self-closing tags in linear O(n) time without backtracking (#55, #92)
  const startTagRegex = /<([A-Za-z][A-Za-z0-9_:-]*)(?![A-Za-z0-9_:-])([^<>]*)>/g;
  const rawBlocks = [];
  let m;

  while ((m = startTagRegex.exec(workoutBody)) !== null) {
    const rawTagName = m[1];
    const tag = rawTagName.toLowerCase();
    const attrs = parseAttrMap(m[2]);

    if (!KNOWN_ZWO_BLOCK_TAGS.has(tag)) {
      warnings.push(`Okänt ZWO-block hoppades över: <${rawTagName}>`);
      continue;
    }
    if (tag === 'textevent') continue;

    for (const [attr, raw] of Object.entries(attrs)) {
      if (!/power/.test(attr) || !(Number(raw) > MAX_PCT_FTP)) continue;
      if (Number(raw) > MAX_ZWO_POWER) {
        throw new Error(
          `Filen verkar ange effekt i procent eller watt (${raw}). ZWO ska ange andel av FTP, till exempel 0.95.`
        );
      }
      const note = `Effekt över ${MAX_PCT_FTP * 100}% av FTP begränsades till ${MAX_PCT_FTP * 100}%.`;
      if (!warnings.includes(note)) warnings.push(note);
    }

    const dur = Number(attrs.duration || 60);

    if (tag === 'warmup') {
      const low = clampPct(attrs.powerlow ?? attrs.power ?? 0.45, 0.45);
      const high = clampPct(attrs.powerhigh ?? attrs.power ?? 0.75, 0.75);
      rawBlocks.push({
        type: 'warmup',
        label: 'Uppvärmning',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'cooldown') {
      const low = clampPct(attrs.powerlow ?? attrs.power ?? 0.65, 0.65);
      const high = clampPct(attrs.powerhigh ?? attrs.power ?? 0.45, 0.45);
      rawBlocks.push({
        type: 'cooldown',
        label: 'Nedvarvning',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'ramp') {
      const low = clampPct(attrs.powerlow ?? 0.6, 0.6);
      const high = clampPct(attrs.powerhigh ?? 0.9, 0.9);
      rawBlocks.push({
        type: 'ramp',
        label: 'Ramp',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'steadystate') {
      const power = clampPct(attrs.power ?? attrs.powerlow, 0.7);
      rawBlocks.push({
        type: 'steady',
        label: classifyPowerZone(power).svLabel,
        durationSec: dur,
        powerStartPct: power,
        powerEndPct: power,
      });
    } else if (tag === 'intervalst') {
      const repeat = assertValidRepeat(attrs.repeat ?? 1);
      const onDur = Number(attrs.onduration || 60);
      const offDur = Number(attrs.offduration || 60);

      let rawOn = attrs.onpower;
      if (rawOn == null && (attrs.poweronlow != null || attrs.poweronhigh != null)) {
        const lo = Number(attrs.poweronlow ?? attrs.poweronhigh);
        const hi = Number(attrs.poweronhigh ?? attrs.poweronlow);
        rawOn = (lo + hi) / 2;
      }
      let rawOff = attrs.offpower;
      if (rawOff == null && (attrs.powerofflow != null || attrs.poweroffhigh != null)) {
        const lo = Number(attrs.powerofflow ?? attrs.poweroffhigh);
        const hi = Number(attrs.poweroffhigh ?? attrs.powerofflow);
        rawOff = (lo + hi) / 2;
      }

      const onPower = clampPct(rawOn, 1.0);
      const offPower = clampPct(rawOff, 0.55);

      for (let r = 1; r <= repeat; r++) {
        rawBlocks.push({
          type: 'interval_on',
          label: `Intervall ${r}/${repeat}`,
          durationSec: onDur,
          powerStartPct: onPower,
          powerEndPct: onPower,
          groupTag: `${repeat}x`,
        });
        rawBlocks.push({
          type: 'interval_off',
          label: `Återhämtning ${r}/${repeat}`,
          durationSec: offDur,
          powerStartPct: offPower,
          powerEndPct: offPower,
          groupTag: `${repeat}x`,
        });
      }
    } else if (tag === 'freeride') {
      rawBlocks.push({
        type: 'freeride',
        label: 'Fri körning',
        durationSec: dur,
        powerStartPct: 0.65,
        powerEndPct: 0.65,
        freeRide: true,
      });
    }
  }

  if (rawBlocks.length === 0) {
    throw new Error('Filen innehåller inget giltigt träningspass.');
  }

  return finalizeWorkout({
    id,
    title,
    description,
    source,
    rawBlocks,
    warnings,
  });
}

function pctFromFields(pctVal, wattsVal, ftp) {
  if (pctVal != null && pctVal !== '') {
    const p = Number(pctVal);
    if (Number.isFinite(p) && p > 0) {
      return clampPct(p <= 3 ? p : p / 100, 0.7);
    }
  }
  if (wattsVal != null && wattsVal !== '') {
    const w = Number(wattsVal);
    const safeFtp = Math.max(50, Number(ftp) || 200);
    if (Number.isFinite(w) && w > 0) {
      return clampPct(w / safeFtp, 0.7);
    }
  }
  return null;
}

function inferPctFromTextOrZone(text = '') {
  const s = text.toLowerCase();
  if (/vo2|z5|zon\s*5|30\/15|40\/20/.test(s)) return 1.15;
  if (/sprint|anaerob|z6|z7/.test(s)) return 1.35;
  if (/tröskel|threshold|z4|zon\s*4|over.?under/.test(s)) return 0.98;
  if (/sweet\s*spot/.test(s)) return 0.90;
  if (/tempo|z3|zon\s*3/.test(s)) return 0.82;
  if (/återhämt|recovery|z1|zon\s*1|lätt/.test(s)) return 0.52;
  return 0.68;
}

function parseDurationMinutes(rawVal, fallback = 60) {
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0) {
    return rawVal;
  }
  const str = String(rawVal ?? '').trim();
  if (!str) return fallback;
  const hms = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(str); // "1:30:00"
  if (hms) return Number(hms[1]) * 60 + Number(hms[2]) + Number(hms[3]) / 60 || fallback;
  const secs = /^(\d+)\s*(?:s|sek|sekunder|sec)$/i.exec(str); // "5400 s"
  if (secs) return Number(secs[1]) / 60 || fallback;
  const clock = /^(\d{1,2}):([0-5]\d)$/.exec(str); // "1:30" = 1 h 30 min
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]) || fallback;
  const hours =
    /(\d+(?:[.,]\d+)?)\s*(?:h|tim(?:me|mar)?)(?![a-zåäö])\s*(?:(\d{1,2})\s*(?:min(?:uter)?|m)?)?/i.exec(str);
  if (hours) {
    return Number(hours[1].replace(',', '.')) * 60 + Number(hours[2] || 0) || fallback;
  }
  const numMatch = /(\d+(?:[.,]\d+)?)/.exec(str);
  if (!numMatch) return fallback;
  const val = Number(numMatch[1].replace(',', '.'));
  if (!Number.isFinite(val) || val <= 0) return fallback;
  return val;
}

const REST_WORDS =
  /(?<![a-zåäö])(?:vila|återhämtning|rest|recovery|lätt|lugnt?|uppvärm|warm|nedvarv|cool)/i;

function extractPowerPctFromClause(clause, ftp) {
  const pctGlobalRe = /(\d{2,3})(?:\s*[-–]\s*(\d{2,3}))?\s*%/g;
  let m;
  while ((m = pctGlobalRe.exec(clause)) !== null) {
    const after = clause.slice(m.index + m[0].length);
    // Skip heart rate percentages like "90-95% av maxpuls", "90% av max", "90% HRmax", "85% puls" (#48, #95)
    if (
      /^\s*(?:av\s+)?(?:max\s*puls|max\b(?!\s*(?:effekt|watt|power))|puls\b|hr(?:max)?\b|mhr\b)/i.test(
        after
      )
    ) {
      continue;
    }
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    return clampPct((lo + hi) / 200, 0.9);
  }
  const watts = /(\d{2,4})(?:\s*[-–]\s*(\d{2,4}))?\s*(?:w|watt)\b/i.exec(clause);
  if (watts) {
    const midWatts = (Number(watts[1]) + Number(watts[2] || watts[1])) / 2;
    return clampPct(midWatts / Math.max(50, Number(ftp) || 200), 0.9);
  }
  return null;
}

function extractIntervalWorkPct(sourceText, matchIndex, matchLen, combinedText, ftp) {
  const afterInterval = sourceText.slice(matchIndex + matchLen);
  // 1. Immediate interval segment right after NxM up to comma/period or rest/warmup keyword (#48, #94)
  const immediateStop = afterInterval.search(
    /[,.;\n]|(?<![a-zåäö])(?:vila|återhämtning|rest|recovery|uppvärm|warm|nedvarv|cool)/i
  );
  const immediateClause =
    immediateStop === -1 ? afterInterval : afterInterval.slice(0, immediateStop);
  const directPct = extractPowerPctFromClause(immediateClause, ftp);
  if (directPct != null) return directPct;

  // 2. Explicit work clause anywhere after NxM (e.g. "6x3 min, vila 2 min på 50%, arbete 115%")
  const clauses = afterInterval.split(/[,.;\n]+/);
  for (const cl of clauses) {
    if (REST_WORDS.test(cl)) {
      continue;
    }
    if (/\b(?:arbete|intervall(?:er)?|work|on|ftp)\b/i.test(cl)) {
      const workPct = extractPowerPctFromClause(cl, ftp);
      if (workPct != null) return workPct;
    }
  }

  const workText = combinedText
    .split(/[,.;\n]+|(?<![a-zåäö])med(?![a-zåäö])/i)
    .map((c) => c.split(REST_WORDS)[0])
    .join(' ');
  return Math.max(0.75, inferPctFromTextOrZone(workText));
}

function buildSafeSteadyBlocks(totalSec, combinedText, warnings, customWarning = '') {
  let targetPct = inferPctFromTextOrZone(combinedText);
  if (targetPct > 0.75) {
    targetPct = 0.70;
    warnings.push(
      customWarning ||
        'Intervalldetaljer kunde inte tolkas automatiskt ur texten – skapades som säker Zon 2-distans.'
    );
  } else if (customWarning) {
    warnings.push(customWarning);
  } else if (/\d\s*[x×]\s*\d/i.test(combinedText)) {
    warnings.push(
      'Texten ser ut att innehålla intervaller som inte kunde tolkas – passet skapades som jämn distans.'
    );
  }

  const warmSec = Math.min(600, Math.round(totalSec * 0.15));
  const coolSec = Math.min(480, Math.round(totalSec * 0.12));
  const mainSec = Math.max(300, totalSec - warmSec - coolSec);

  return [
    {
      type: 'warmup',
      label: 'Uppvärmning',
      durationSec: warmSec,
      powerStartPct: 0.48,
      powerEndPct: Math.min(0.75, targetPct),
      isRamp: true,
    },
    {
      type: 'steady',
      label: classifyPowerZone(targetPct).svLabel,
      durationSec: mainSec,
      powerStartPct: targetPct,
      powerEndPct: targetPct,
    },
    {
      type: 'cooldown',
      label: 'Nedvarvning',
      durationSec: coolSec,
      powerStartPct: Math.min(0.68, targetPct),
      powerEndPct: 0.45,
      isRamp: true,
    },
  ];
}

export function normalizeRoburPlannedWorkout(planItem, fallbackFtp = 200) {
  if (!planItem || typeof planItem !== 'object') {
    throw new Error('Ogiltigt träningspassobjekt.');
  }

  const title =
    planItem.title ||
    planItem.name ||
    planItem.workout_name ||
    planItem.session_name ||
    'Planerat pass (RoburformaAI)';
  const description =
    planItem.description || planItem.details || planItem.summary || planItem.notes || '';
  const why = planItem.why || planItem.rationale || '';
  const scheduledDate = planItem.date || planItem.scheduled_date || null;
  const rawSegments =
    planItem.segments || planItem.blocks || planItem.steps || planItem.intervals || null;

  const rawBlocks = [];
  const warnings = [];

  if (Array.isArray(rawSegments) && rawSegments.length > 0) {
    for (const seg of rawSegments) {
      if (!seg || typeof seg !== 'object') {
        throw new Error('Passet innehåller ett tomt eller trasigt block.');
      }
      if (seg.repeat && (seg.on_duration_sec || seg.on_duration_min)) {
        const repeat = assertValidRepeat(seg.repeat);
        const onSec = seg.on_duration_sec
          ? Number(seg.on_duration_sec)
          : Number(seg.on_duration_min) * 60;
        const offSec = seg.off_duration_sec
          ? Number(seg.off_duration_sec)
          : Number(seg.off_duration_min || 2) * 60;
        const onPct =
          pctFromFields(seg.on_power_pct_ftp, seg.on_watts, fallbackFtp) ?? 1.0;
        const offPct =
          pctFromFields(seg.off_power_pct_ftp, seg.off_watts, fallbackFtp) ?? 0.55;
        for (let r = 1; r <= repeat; r++) {
          rawBlocks.push({
            type: 'interval_on',
            label: `Intervall ${r}/${repeat}`,
            durationSec: onSec,
            powerStartPct: onPct,
            powerEndPct: onPct,
            groupTag: `${repeat}x`,
          });
          rawBlocks.push({
            type: 'interval_off',
            label: `Vila ${r}/${repeat}`,
            durationSec: offSec,
            powerStartPct: offPct,
            powerEndPct: offPct,
            groupTag: `${repeat}x`,
          });
        }
      } else {
        const durSec = seg.duration_sec
          ? Number(seg.duration_sec)
          : Number(seg.duration_min || seg.duration_minutes || 10) * 60;
        const lowPct = pctFromFields(
          seg.power_pct_ftp_low ?? seg.power_pct_ftp ?? seg.power_low,
          seg.watts_low ?? seg.target_watts,
          fallbackFtp
        );
        const highPct = pctFromFields(
          seg.power_pct_ftp_high ?? seg.power_pct_ftp ?? seg.power_high,
          seg.watts_high ?? seg.target_watts,
          fallbackFtp
        );
        const fallback = inferPctFromTextOrZone(`${seg.label || ''} ${title}`);
        const p1 = lowPct ?? fallback;
        const p2 = highPct ?? p1;
        const lbl = seg.label || seg.name || classifyPowerZone((p1 + p2) / 2).svLabel;
        const isWarm = /uppvärm|warm/i.test(lbl);
        const isCool = /nedvarv|cool/i.test(lbl);
        rawBlocks.push({
          type: isWarm ? 'warmup' : isCool ? 'cooldown' : 'steady',
          label: lbl,
          durationSec: durSec,
          powerStartPct: p1,
          powerEndPct: p2,
          isRamp: Math.abs(p2 - p1) > 0.005,
        });
      }
    }
  } else {
    const totalMin = parseDurationMinutes(
      planItem.duration_minutes ?? planItem.duration_min ?? planItem.duration,
      60
    );
    const totalSec = Math.max(600, Math.round(totalMin * 60));
    const maxTotalSec = Math.round(totalSec * 1.2);
    const combinedText = `${title} ${description}`;

    // #48: Require non-decimal prefix, support decimal comma & range, and disallow bare 'm' (meters)
    const unit = "(min(?:uter)?\\b|s(?:ek(?:under)?)?\\b|['’′])";
    const num = '(\\d+(?:[.,]\\d+)?)';
    const intervalRe = new RegExp(
      `(?<![\\d.,])(\\d+)\\s*[x×]\\s*${num}(?:\\s*[-–]\\s*${num})?\\s*${unit}`,
      'i'
    );
    const restRe = new RegExp(
      `(?:${num}\\s*${unit}\\s*(?:vila|återhämtning|lugnt?(?!\\s+(?:uppvärm|nedvarv))|rest|recovery|easy))` +
        `|(?:(?:vila|återhämtning|rest|recovery)\\D{0,10}${num}\\s*${unit})` +
        `|(?:\\bmed\\s+${num}\\s*${unit})`,
      'i'
    );
    const secPerUnit = (u) => (/^s/i.test(u) ? 1 : 60);

    let matchSource = description;
    let intervalMatch = intervalRe.exec(description);
    if (!intervalMatch) {
      matchSource = combinedText;
      intervalMatch = intervalRe.exec(combinedText);
    }

    if (intervalMatch) {
      const repeat = assertValidRepeat(intervalMatch[1]);
      const onMinLo = Number(intervalMatch[2].replace(',', '.'));
      const onMinHi = intervalMatch[3]
        ? Number(intervalMatch[3].replace(',', '.'))
        : onMinLo;
      const onSec = Math.max(10, Math.round(((onMinLo + onMinHi) / 2) * secPerUnit(intervalMatch[4])));

      // #95: Detect outer sets prefix like "3x13x30s", "3 set av 10x30 s", "3x(10x30 s)"
      const beforeInterval = matchSource.slice(0, intervalMatch.index);
      const setPrefixMatch = /(\d+)\s*(?:[x×]\s*\(?|set\s*(?:av|om|à)?\s*)$/i.exec(beforeInterval);
      const sets = setPrefixMatch ? assertValidRepeat(setPrefixMatch[1]) : 1;

      const afterInterval = matchSource.slice(intervalMatch.index + intervalMatch[0].length);
      if (intervalRe.test(afterInterval)) {
        warnings.push('Passet har fler intervalldelar som inte kunde läsas.');
      }

      // #95: Detect short/short like "3x10 min 30/15 @ 120%"
      const immediateStop = afterInterval.search(
        /[,.;\n]|(?<![a-zåäö])(?:vila|återhämtning|rest|recovery|uppvärm|warm|nedvarv|cool)/i
      );
      const immediateClause =
        immediateStop === -1 ? afterInterval : afterInterval.slice(0, immediateStop);
      const shortShortMatch = onSec >= 120 ? /\b(\d{2})\/(\d{2})\b/.exec(immediateClause) : null;

      const pct = extractIntervalWorkPct(
        matchSource,
        intervalMatch.index,
        intervalMatch[0].length,
        combinedText,
        fallbackFtp
      );

      if (shortShortMatch) {
        const microOn = Math.max(10, Number(shortShortMatch[1]));
        const microOff = Math.max(5, Number(shortShortMatch[2]));
        const repsPerBlock = Math.max(1, Math.floor(onSec / (microOn + microOff)));
        const blockRestSec = 180;
        const totalWorkReps = repeat * repsPerBlock;
        const setTotalSec =
          repeat * (repsPerBlock * microOn + Math.max(0, repsPerBlock - 1) * microOff) +
          Math.max(0, repeat - 1) * blockRestSec;

        if (totalWorkReps > MAX_REPEATS * 2 || setTotalSec + 120 > maxTotalSec) {
          rawBlocks.push(
            ...buildSafeSteadyBlocks(
              totalSec,
              combinedText,
              warnings,
              'Intervallsetet rymdes inte inom passets planerade längd – skapades som säker Zon 2-distans.'
            )
          );
        } else {
          const budgetForWarmCool = Math.min(
            maxTotalSec - setTotalSec,
            Math.max(240, totalSec - setTotalSec)
          );
          const warmSec = Math.max(60, Math.round(budgetForWarmCool * 0.6));
          const coolSec = Math.max(60, budgetForWarmCool - warmSec);
          rawBlocks.push({
            type: 'warmup',
            label: 'Uppvärmning',
            durationSec: warmSec,
            powerStartPct: 0.48,
            powerEndPct: 0.74,
            isRamp: true,
          });
          for (let sIdx = 1; sIdx <= repeat; sIdx++) {
            for (let r = 1; r <= repsPerBlock; r++) {
              rawBlocks.push({
                type: 'interval_on',
                label: `Set ${sIdx} • ${microOn}/${microOff} (${r}/${repsPerBlock})`,
                durationSec: microOn,
                powerStartPct: pct,
                powerEndPct: pct,
                groupTag: `${repeat}x`,
              });
              if (r < repsPerBlock) {
                rawBlocks.push({
                  type: 'interval_off',
                  label: `Kort vila ${r}/${repsPerBlock - 1}`,
                  durationSec: microOff,
                  powerStartPct: 0.52,
                  powerEndPct: 0.52,
                  groupTag: `${repeat}x`,
                });
              }
            }
            if (sIdx < repeat) {
              rawBlocks.push({
                type: 'interval_off',
                label: `Setvila ${sIdx}/${repeat - 1}`,
                durationSec: blockRestSec,
                powerStartPct: 0.52,
                powerEndPct: 0.52,
                groupTag: `${repeat}x`,
              });
            }
          }
          rawBlocks.push({
            type: 'cooldown',
            label: 'Nedvarvning',
            durationSec: coolSec,
            powerStartPct: 0.65,
            powerEndPct: 0.45,
            isRamp: true,
          });
        }
      } else if (sets * repeat * onSec > totalSec || sets * repeat > MAX_REPEATS) {
        // #48: Reject impossible intervals whose work time alone exceeds planned duration
        rawBlocks.push(
          ...buildSafeSteadyBlocks(
            totalSec,
            combinedText,
            warnings,
            'Intervalltiden i texten överskred passets planerade tid – skapades som säker Zon 2-distans.'
          )
        );
      } else {
        const defaultOffSec = Math.max(30, Math.min(300, Math.round(onSec * 0.5)));
        const restMatch = restRe.exec(afterInterval);
        const restIdx = restMatch ? [1, 3, 5].find((i) => restMatch[i]) : null;
        const parsedRestSec = restIdx
          ? Number(restMatch[restIdx].replace(',', '.')) * secPerUnit(restMatch[restIdx + 1])
          : 0;
        let offSec = parsedRestSec ? Math.round(parsedRestSec) : defaultOffSec;

        const setRestSec = sets > 1 ? 180 : 0;
        const calcSetTotal = (o) =>
          sets * (repeat * onSec + Math.max(0, repeat - 1) * o) + Math.max(0, sets - 1) * setRestSec;

        if (offSec > 2 * onSec || calcSetTotal(offSec) + 240 > maxTotalSec) {
          offSec = defaultOffSec;
        }
        if (calcSetTotal(offSec) + 240 > maxTotalSec && repeat > 1) {
          offSec = Math.max(
            15,
            Math.floor(
              (maxTotalSec - 240 - sets * repeat * onSec - Math.max(0, sets - 1) * setRestSec) /
                (sets * (repeat - 1))
            )
          );
        }

        const setTotalSec = calcSetTotal(offSec);
        if (setTotalSec + 120 > maxTotalSec) {
          rawBlocks.push(
            ...buildSafeSteadyBlocks(
              totalSec,
              combinedText,
              warnings,
              'Intervallsetet rymdes inte inom passets planerade längd – skapades som säker Zon 2-distans.'
            )
          );
        } else {
          const budgetForWarmCool = Math.min(
            maxTotalSec - setTotalSec,
            Math.max(240, totalSec - setTotalSec)
          );
          const warmSec = Math.max(60, Math.round(budgetForWarmCool * 0.6));
          const coolSec = Math.max(60, budgetForWarmCool - warmSec);

          rawBlocks.push({
            type: 'warmup',
            label: 'Uppvärmning',
            durationSec: warmSec,
            powerStartPct: 0.48,
            powerEndPct: 0.74,
            isRamp: true,
          });
          for (let sIdx = 1; sIdx <= sets; sIdx++) {
            for (let r = 1; r <= repeat; r++) {
              rawBlocks.push({
                type: 'interval_on',
                label: sets > 1 ? `Set ${sIdx}/${sets} • Intervall ${r}/${repeat}` : `Intervall ${r}/${repeat}`,
                durationSec: onSec,
                powerStartPct: pct,
                powerEndPct: pct,
                groupTag: `${repeat}x`,
              });
              if (r < repeat) {
                rawBlocks.push({
                  type: 'interval_off',
                  label: `Återhämtning ${r}/${repeat - 1}`,
                  durationSec: offSec,
                  powerStartPct: 0.52,
                  powerEndPct: 0.52,
                  groupTag: `${repeat}x`,
                });
              }
            }
            if (sIdx < sets) {
              rawBlocks.push({
                type: 'interval_off',
                label: `Setvila ${sIdx}/${sets - 1}`,
                durationSec: setRestSec,
                powerStartPct: 0.52,
                powerEndPct: 0.52,
                groupTag: `${repeat}x`,
              });
            }
          }
          rawBlocks.push({
            type: 'cooldown',
            label: 'Nedvarvning',
            durationSec: coolSec,
            powerStartPct: 0.65,
            powerEndPct: 0.45,
            isRamp: true,
          });
        }
      }
    } else {
      rawBlocks.push(...buildSafeSteadyBlocks(totalSec, combinedText, warnings));
    }
  }

  return finalizeWorkout({
    id: planItem.id ? `robur-${planItem.id}` : undefined,
    title,
    description,
    why,
    source: 'roburformaai',
    scheduledDate,
    rawBlocks,
    warnings,
  });
}

export const BUILT_IN_WORKOUTS = [
  finalizeWorkout({
    id: 'builtin-recovery-spin',
    title: 'Recovery Spin (30 min)',
    description: 'Lätt återhämtningspass i 45–52% FTP för genomblödning och pigga ben.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Mjuk inledning', durationSec: 300, powerStartPct: 0.42, powerEndPct: 0.50, isRamp: true },
      { type: 'steady', label: 'Aktiv återhämtning', durationSec: 1200, powerStartPct: 0.50, powerEndPct: 0.50 },
      { type: 'cooldown', label: 'Utvarvning', durationSec: 300, powerStartPct: 0.50, powerEndPct: 0.42, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-z2-endurance',
    title: 'Zon 2 Aerob Bas (60 min)',
    description: 'Jämn distanskörning i 68–72% FTP med fokus på låg pulsdrift (Pw:Hr).',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Mjuk start', durationSec: 480, powerStartPct: 0.50, powerEndPct: 0.68, isRamp: true },
      { type: 'steady', label: 'Zon 2 Distans', durationSec: 2760, powerStartPct: 0.70, powerEndPct: 0.70 },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 360, powerStartPct: 0.65, powerEndPct: 0.48, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-steady-miles-90',
    title: 'Steady Miles Distans (90 min)',
    description: 'Uthållighetspass med lätta kadens-/effektvågor i Z2 (66–74% FTP).',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.68, isRamp: true },
      { type: 'steady', label: 'Distansblock 1', durationSec: 1400, powerStartPct: 0.68, powerEndPct: 0.68 },
      { type: 'steady', label: 'Övre Z2', durationSec: 1400, powerStartPct: 0.73, powerEndPct: 0.73 },
      { type: 'steady', label: 'Distansblock 2', durationSec: 1400, powerStartPct: 0.69, powerEndPct: 0.69 },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 600, powerStartPct: 0.66, powerEndPct: 0.46, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-tempo-waves',
    title: 'Tempo Waves 3×12',
    description: '3×12 min i Z3 Tempo (82% FTP) med 4 min lugn Z1/Z2-vila.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.75, isRamp: true },
      { type: 'interval_on', label: 'Tempo 1/3', durationSec: 720, powerStartPct: 0.82, powerEndPct: 0.82, groupTag: '3x' },
      { type: 'interval_off', label: 'Vila 1/2', durationSec: 240, powerStartPct: 0.55, powerEndPct: 0.55, groupTag: '3x' },
      { type: 'interval_on', label: 'Tempo 2/3', durationSec: 720, powerStartPct: 0.82, powerEndPct: 0.82, groupTag: '3x' },
      { type: 'interval_off', label: 'Vila 2/2', durationSec: 240, powerStartPct: 0.55, powerEndPct: 0.55, groupTag: '3x' },
      { type: 'interval_on', label: 'Tempo 3/3', durationSec: 720, powerStartPct: 0.82, powerEndPct: 0.82, groupTag: '3x' },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 360, powerStartPct: 0.65, powerEndPct: 0.45, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-sweetspot-3x15',
    title: 'Sweet Start 3×15',
    description: '3×15 min @ 88% FTP med 4 min lugn trampning mellan blocken.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.45, powerEndPct: 0.75, isRamp: true },
      { type: 'interval_on', label: 'Sweet Spot 1/3', durationSec: 900, powerStartPct: 0.88, powerEndPct: 0.88, groupTag: '3x' },
      { type: 'interval_off', label: 'Återhämtning 1/2', durationSec: 240, powerStartPct: 0.52, powerEndPct: 0.52, groupTag: '3x' },
      { type: 'interval_on', label: 'Sweet Spot 2/3', durationSec: 900, powerStartPct: 0.88, powerEndPct: 0.88, groupTag: '3x' },
      { type: 'interval_off', label: 'Återhämtning 2/2', durationSec: 240, powerStartPct: 0.52, powerEndPct: 0.52, groupTag: '3x' },
      { type: 'interval_on', label: 'Sweet Spot 3/3', durationSec: 900, powerStartPct: 0.88, powerEndPct: 0.88, groupTag: '3x' },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 420, powerStartPct: 0.65, powerEndPct: 0.45, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-sweetspot-2x20',
    title: 'Big Twenties 2×20 Sweet Spot',
    description: 'Klassikern 2×20 min @ 91% FTP för stark tröskeluthållighet.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.76, isRamp: true },
      { type: 'interval_on', label: 'Sweet Spot 1/2', durationSec: 1200, powerStartPct: 0.91, powerEndPct: 0.91, groupTag: '2x' },
      { type: 'interval_off', label: 'Vila', durationSec: 300, powerStartPct: 0.52, powerEndPct: 0.52, groupTag: '2x' },
      { type: 'interval_on', label: 'Sweet Spot 2/2', durationSec: 1200, powerStartPct: 0.91, powerEndPct: 0.91, groupTag: '2x' },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 420, powerStartPct: 0.65, powerEndPct: 0.45, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-twin-fifteens',
    title: 'Twin Fifteens 2×15 Tröskel',
    description: '2×15 min @ 99% FTP med 6 min återhämtning. Ren FTP-byggare.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.78, isRamp: true },
      { type: 'interval_on', label: 'Tröskel 1/2', durationSec: 900, powerStartPct: 0.99, powerEndPct: 0.99, groupTag: '2x' },
      { type: 'interval_off', label: 'Återhämtning', durationSec: 360, powerStartPct: 0.52, powerEndPct: 0.52, groupTag: '2x' },
      { type: 'interval_on', label: 'Tröskel 2/2', durationSec: 900, powerStartPct: 0.99, powerEndPct: 0.99, groupTag: '2x' },
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 540, powerStartPct: 0.65, powerEndPct: 0.45, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-over-under',
    title: 'Over & Under Tröskel',
    description: 'Växlar mellan 92% och 105% FTP för att träna laktatclearance under belastning.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.78, isRamp: true },
      ...Array.from({ length: 4 }, (_, i) => [
        { type: 'interval_on', label: `Under ${i + 1}/4 (92%)`, durationSec: 180, powerStartPct: 0.92, powerEndPct: 0.92, groupTag: '4x' },
        { type: 'interval_on', label: `Over ${i + 1}/4 (105%)`, durationSec: 120, powerStartPct: 1.05, powerEndPct: 1.05, groupTag: '4x' },
      ]).flat(),
      { type: 'steady', label: 'Aktiv vila', durationSec: 300, powerStartPct: 0.52, powerEndPct: 0.52 },
      ...Array.from({ length: 4 }, (_, i) => [
        { type: 'interval_on', label: `Under ${i + 1}/4 (92%)`, durationSec: 180, powerStartPct: 0.92, powerEndPct: 0.92, groupTag: '4x' },
        { type: 'interval_on', label: `Over ${i + 1}/4 (105%)`, durationSec: 120, powerStartPct: 1.05, powerEndPct: 1.05, groupTag: '4x' },
      ]).flat(),
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 420, powerStartPct: 0.65, powerEndPct: 0.45, isRamp: true },
    ],
  }),
  parseZwoWorkout(
    `<workout_file>
      <name>Rønnestad 30/15 Starter</name>
      <description>3 set av 10×30s @ 120% FTP / 15s @ 50% FTP. Hög tid i VO2max.</description>
      <workout>
        <Warmup Duration="600" PowerLow="0.45" PowerHigh="0.75" />
        <IntervalsT Repeat="10" OnDuration="30" OffDuration="15" OnPower="1.20" OffPower="0.50" />
        <SteadyState Duration="180" Power="0.50" />
        <IntervalsT Repeat="10" OnDuration="30" OffDuration="15" OnPower="1.20" OffPower="0.50" />
        <SteadyState Duration="180" Power="0.50" />
        <IntervalsT Repeat="10" OnDuration="30" OffDuration="15" OnPower="1.20" OffPower="0.50" />
        <Cooldown Duration="420" PowerLow="0.65" PowerHigh="0.45" />
      </workout>
    </workout_file>`,
    { id: 'builtin-ronnestad', source: 'library' }
  ),
  parseZwoWorkout(
    `<workout_file>
      <name>Five by Four VO2max (5×4 min)</name>
      <description>5×4 min @ 113% FTP med 3 min återhämtning för maximalt syreupptag.</description>
      <workout>
        <Warmup Duration="600" PowerLow="0.48" PowerHigh="0.76" />
        <IntervalsT Repeat="5" OnDuration="240" OffDuration="180" OnPower="1.13" OffPower="0.52" />
        <Cooldown Duration="420" PowerLow="0.65" PowerHigh="0.45" />
      </workout>
    </workout_file>`,
    { id: 'builtin-vo2-5x4', source: 'library' }
  ),
  finalizeWorkout({
    id: 'builtin-sprint-bursts',
    title: 'Anaeroba Sprintspurter 8×20s',
    description: '8×20 sek explosiva spurter @ 160% FTP med 2 min 40 sek aktiv vila.',
    source: 'library',
    rawBlocks: [
      { type: 'warmup', label: 'Uppvärmning', durationSec: 600, powerStartPct: 0.48, powerEndPct: 0.75, isRamp: true },
      ...Array.from({ length: 8 }, (_, i) => [
        { type: 'interval_on', label: `Spurt ${i + 1}/8`, durationSec: 20, powerStartPct: 1.60, powerEndPct: 1.60, groupTag: '8x' },
        { type: 'interval_off', label: `Lätt rull ${i + 1}/8`, durationSec: 160, powerStartPct: 0.52, powerEndPct: 0.52, groupTag: '8x' },
      ]).flat(),
      { type: 'cooldown', label: 'Nedvarvning', durationSec: 420, powerStartPct: 0.62, powerEndPct: 0.44, isRamp: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-free-ride',
    title: 'Fri Körning (Manuellt Motstånd)',
    description: 'Styr motståndet/lutningen helt fritt på din Wahoo KICKR i 45 minuter.',
    source: 'library',
    rawBlocks: [
      { type: 'freeride', label: 'Fri körning', durationSec: 2700, powerStartPct: 0.65, powerEndPct: 0.65, freeRide: true },
    ],
  }),
  finalizeWorkout({
    id: 'builtin-nordmarken',
    title: 'Fri körning i Nordmarken',
    description: 'Upp till 4 timmar fri körning. Med 3D-världen på följer KICKR vägens lutning. Avsluta när du vill.',
    source: 'library',
    rawBlocks: [
      { type: 'freeride', label: 'Fri körning', durationSec: 14400, powerStartPct: 0.65, powerEndPct: 0.65, freeRide: true },
    ],
  }),
];
