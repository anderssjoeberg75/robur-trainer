/**
 * Hardened workout parser, power zone classifier, .zwo XML parser,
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

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function classifyPowerZone(pctFtp) {
  const pct = Number(pctFtp) || 0;
  for (const zone of POWER_ZONES) {
    if (pct <= zone.maxPct) return zone;
  }
  return POWER_ZONES[POWER_ZONES.length - 1];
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
  const re = /([A-Za-z0-9_:-]+)\s*=\s*["']([^"']*)["']/g;
  let match;
  while ((match = re.exec(attrStr)) !== null) {
    attrs[match[1].toLowerCase()] = match[2];
  }
  return attrs;
}

function extractXmlText(xml, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1].trim() : '';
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
    id: id || `wo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
  // 1. Strip XML comments first (#26)
  const xml = String(xmlString || '').replace(/<!--[\s\S]*?-->/g, '');
  const title = decodeXmlEntities(extractXmlText(xml, 'name')) || 'Importerat ZWO-pass';
  const description = decodeXmlEntities(extractXmlText(xml, 'description')) || '';
  const workoutBody = extractXmlText(xml, 'workout');

  if (!workoutBody) {
    throw new Error('Filen innehåller inget giltigt träningspass.');
  }

  const warnings = [];
  const anyTagRegex = /<([A-Za-z0-9_:-]+)\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1>)/g;
  const rawBlocks = [];
  let m;

  while ((m = anyTagRegex.exec(workoutBody)) !== null) {
    const rawTagName = m[1];
    const tag = rawTagName.toLowerCase();
    const attrs = parseAttrMap(m[2]);

    if (!KNOWN_ZWO_BLOCK_TAGS.has(tag)) {
      warnings.push(`Okänt ZWO-block hoppades över: <${rawTagName}>`);
      continue;
    }
    if (tag === 'textevent') continue;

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

export function normalizeRoburPlannedWorkout(planItem, fallbackFtp = 200) {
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
    const totalMin = Number(
      planItem.duration_minutes || planItem.duration_min || planItem.duration || 60
    );
    const totalSec = Math.max(600, Math.round(totalMin * 60));
    const combinedText = `${title} ${description}`;

    // #9: Match NxM min or NxM' without greedy rest capture
    const intervalRe = /(\d+)\s*[x×]\s*(\d+)\s*(?:min(?:uter)?\b|m\b|['’′])/i;
    const pctRe = /(\d{2,3})(?:\s*[-–]\s*(\d{2,3}))?\s*%/;
    const restRe =
      /(?:(\d+)\s*(?:min(?:uter)?\b|['’′])\s*(?:vila|återhämtning|lugn(?:t)?|rest|recovery|easy))|(?:(?:vila|återhämtning|rest|recovery)\D{0,10}(\d+)\s*(?:min(?:uter)?\b|['’′]))|(?:\bmed\s+(\d+)\s*(?:min(?:uter)?\b|['’′]))/i;

    const intervalMatch = intervalRe.exec(description) || intervalRe.exec(combinedText);

    if (intervalMatch) {
      const repeat = assertValidRepeat(intervalMatch[1]);
      const onSec = Number(intervalMatch[2]) * 60;

      const pctMatch = pctRe.exec(description) || pctRe.exec(combinedText);
      let pct;
      if (pctMatch) {
        const pLo = Number(pctMatch[1]);
        const pHi = pctMatch[2] ? Number(pctMatch[2]) : pLo;
        pct = clampPct((pLo + pHi) / 200, 0.9);
      } else {
        pct = inferPctFromTextOrZone(combinedText);
      }

      const defaultOffSec = Math.max(60, Math.round(onSec * 0.5));
      const restMatch = restRe.exec(description) || restRe.exec(combinedText);
      const parsedRestMin = restMatch
        ? Number(restMatch[1] || restMatch[2] || restMatch[3])
        : null;
      let offSec = parsedRestMin ? parsedRestMin * 60 : defaultOffSec;

      // Sanity check (#9): never allow rest > 2x work or total set exceeding 120% of planned duration
      if (
        offSec > 2 * onSec ||
        repeat * onSec + (repeat - 1) * offSec > totalSec * 1.2
      ) {
        offSec = defaultOffSec;
      }

      const setTotalSec = repeat * onSec + (repeat - 1) * offSec;
      const remainingSec = Math.max(240, totalSec - setTotalSec);
      const warmSec = Math.round(remainingSec * 0.6);
      const coolSec = Math.max(120, totalSec - setTotalSec - warmSec);

      rawBlocks.push({
        type: 'warmup',
        label: 'Uppvärmning',
        durationSec: warmSec,
        powerStartPct: 0.48,
        powerEndPct: 0.74,
        isRamp: true,
      });
      for (let r = 1; r <= repeat; r++) {
        rawBlocks.push({
          type: 'interval_on',
          label: `Intervall ${r}/${repeat}`,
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
      rawBlocks.push({
        type: 'cooldown',
        label: 'Nedvarvning',
        durationSec: coolSec,
        powerStartPct: 0.65,
        powerEndPct: 0.45,
        isRamp: true,
      });
    } else {
      let targetPct = inferPctFromTextOrZone(combinedText);
      // #9: Never create a single 40+ min steady block above 75% FTP when intervals couldn't be parsed
      if (targetPct > 0.75) {
        targetPct = 0.70;
        warnings.push(
          'Intervalldetaljer kunde inte tolkas automatiskt ur texten – skapades som säker Zon 2-distans.'
        );
      }
      const warmSec = Math.min(600, Math.round(totalSec * 0.15));
      const coolSec = Math.min(480, Math.round(totalSec * 0.12));
      const mainSec = Math.max(300, totalSec - warmSec - coolSec);

      rawBlocks.push({
        type: 'warmup',
        label: 'Uppvärmning',
        durationSec: warmSec,
        powerStartPct: 0.48,
        powerEndPct: Math.min(0.75, targetPct),
        isRamp: true,
      });
      rawBlocks.push({
        type: 'steady',
        label: classifyPowerZone(targetPct).svLabel,
        durationSec: mainSec,
        powerStartPct: targetPct,
        powerEndPct: targetPct,
      });
      rawBlocks.push({
        type: 'cooldown',
        label: 'Nedvarvning',
        durationSec: coolSec,
        powerStartPct: Math.min(0.68, targetPct),
        powerEndPct: 0.45,
        isRamp: true,
      });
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
  parseZwoWorkout(
    `<workout_file>
      <name>Five Sprints (Explosiv 30 min)</name>
      <description>5×20s neuromuskulära spurter @ 160% FTP med god återhämtning mellan dragen.</description>
      <workout>
        <Warmup Duration="480" PowerLow="0.48" PowerHigh="0.75" />
        <IntervalsT Repeat="5" OnDuration="20" OffDuration="180" OnPower="1.60" OffPower="0.55" />
        <Cooldown Duration="320" PowerLow="0.65" PowerHigh="0.45" />
      </workout>
    </workout_file>`,
    { id: 'builtin-five-sprints', source: 'library' }
  ),
  finalizeWorkout({
    id: 'builtin-freeride',
    title: 'Fri Körning (Manuellt Motstånd)',
    description: 'Styr motstånd/lutning fritt på din Wahoo KICKR medan puls och effekt spelas in.',
    source: 'library',
    rawBlocks: [
      { type: 'freeride', label: 'Fri körning', durationSec: 3600, powerStartPct: 0.65, powerEndPct: 0.65, freeRide: true },
    ],
  }),
];
