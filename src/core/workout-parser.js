/**
 * Workout parser, power zone classifier, .zwo XML parser/exporter, and
 * RoburformaAI planned-session normalizer.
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

export function classifyPowerZone(pctFtp) {
  const pct = Number(pctFtp) || 0;
  for (const zone of POWER_ZONES) {
    if (pct <= zone.maxPct) return zone;
  }
  return POWER_ZONES[POWER_ZONES.length - 1];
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
}) {
  let cursorSec = 0;
  const blocks = [];

  for (const b of rawBlocks) {
    const durationSec = Math.max(5, Math.round(Number(b.durationSec) || 60));
    const startPct = Number(b.powerStartPct ?? 0.6);
    const endPct = Number(b.powerEndPct ?? startPct);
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
  // Estimate IF & TSS via 4th-power weighted average across timeline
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

  // Determine primary badge(s) based on work blocks (excluding warmup/cooldown/recovery)
  const zoneDurations = {};
  for (const b of blocks) {
    if (b.type === 'warmup' || b.type === 'cooldown') continue;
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
    blocks,
  };
}

export function parseZwoWorkout(xmlString, { id, source = 'zwo' } = {}) {
  const xml = String(xmlString || '');
  const title = extractXmlText(xml, 'name') || 'Importerat ZWO-pass';
  const description = extractXmlText(xml, 'description') || '';
  const workoutBody = extractXmlText(xml, 'workout') || xml;

  const tagRegex =
    /<(Warmup|Cooldown|SteadyState|Ramp|IntervalsT|FreeRide|Freeride)\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1>)/gi;
  const rawBlocks = [];
  let m;

  while ((m = tagRegex.exec(workoutBody)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = parseAttrMap(m[2]);
    const dur = Number(attrs.duration || 60);

    if (tag === 'warmup') {
      const low = Number(attrs.powerlow ?? attrs.power ?? 0.45);
      const high = Number(attrs.powerhigh ?? attrs.power ?? 0.75);
      rawBlocks.push({
        type: 'warmup',
        label: 'Uppvärmning',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'cooldown') {
      const low = Number(attrs.powerlow ?? attrs.power ?? 0.65);
      const high = Number(attrs.powerhigh ?? attrs.power ?? 0.45);
      rawBlocks.push({
        type: 'cooldown',
        label: 'Nedvarvning',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'ramp') {
      const low = Number(attrs.powerlow ?? 0.6);
      const high = Number(attrs.powerhigh ?? 0.9);
      rawBlocks.push({
        type: 'ramp',
        label: 'Ramp',
        durationSec: dur,
        powerStartPct: low,
        powerEndPct: high,
        isRamp: true,
      });
    } else if (tag === 'steadystate') {
      const power = Number(attrs.power ?? attrs.powerlow ?? 0.7);
      rawBlocks.push({
        type: 'steady',
        label: classifyPowerZone(power).svLabel,
        durationSec: dur,
        powerStartPct: power,
        powerEndPct: power,
      });
    } else if (tag === 'intervalst') {
      const repeat = Math.max(1, Math.round(Number(attrs.repeat || 1)));
      const onDur = Number(attrs.onduration || 60);
      const offDur = Number(attrs.offduration || 60);
      const onPower = Number(attrs.onpower || 1.0);
      const offPower = Number(attrs.offpower || 0.55);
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

  return finalizeWorkout({
    id,
    title,
    description,
    source,
    rawBlocks:
      rawBlocks.length > 0
        ? rawBlocks
        : [{ type: 'steady', label: 'Distans', durationSec: 1800, powerStartPct: 0.68 }],
  });
}

function normalizePct(val, fallbackFtp = 200) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 3.0) return n; // Already fraction like 0.90
  if (n <= 180) return n / 100; // Percentage like 90 -> 0.90
  return n / fallbackFtp; // Absolute watts -> fraction of FTP
}

function inferPctFromTextOrZone(text = '') {
  const s = text.toLowerCase();
  if (/vo2|z5|zon\s*5|30\/15|40\/20/.test(s)) return 1.15;
  if (/sprint|anaerob|z6|z7/.test(s)) return 1.35;
  if (/tröskel|threshold|z4|zon\s*4|over.?under/.test(s)) return 0.98;
  if (/sweet\s*spot/.test(s)) return 0.90;
  if (/tempo|z3|zon\s*3/.test(s)) return 0.82;
  if (/återhämt|recovery|z1|zon\s*1|lätt/.test(s)) return 0.52;
  return 0.68; // Default Z2 endurance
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

  if (Array.isArray(rawSegments) && rawSegments.length > 0) {
    for (const seg of rawSegments) {
      if (seg.repeat && (seg.on_duration_sec || seg.on_duration_min)) {
        const repeat = Math.max(1, Number(seg.repeat));
        const onSec = seg.on_duration_sec
          ? Number(seg.on_duration_sec)
          : Number(seg.on_duration_min) * 60;
        const offSec = seg.off_duration_sec
          ? Number(seg.off_duration_sec)
          : Number(seg.off_duration_min || 2) * 60;
        const onPct =
          normalizePct(seg.on_power_pct_ftp ?? seg.on_watts, fallbackFtp) ?? 1.0;
        const offPct =
          normalizePct(seg.off_power_pct_ftp ?? seg.off_watts, fallbackFtp) ?? 0.55;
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
        const lowPct = normalizePct(
          seg.power_pct_ftp_low ?? seg.power_low ?? seg.power_pct_ftp ?? seg.target_watts,
          fallbackFtp
        );
        const highPct = normalizePct(
          seg.power_pct_ftp_high ?? seg.power_high ?? seg.power_pct_ftp ?? seg.target_watts,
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
    // Synthesize structured blocks from prose description + total duration
    const totalMin = Number(
      planItem.duration_minutes || planItem.duration_min || planItem.duration || 60
    );
    const totalSec = Math.max(600, Math.round(totalMin * 60));
    const combinedText = `${title} ${description}`;

    // Look for pattern like "5x4 min @ 112% FTP med 3 min" (prefer description with explicit %, then combined text)
    const intervalRe =
      /(\d+)\s*[x×]\s*(\d+)\s*(?:min|'|m)\b(?:[^0-9%]{0,20}(\d{2,3})\s*%)?(?:[^0-9]{0,30}(\d+)\s*(?:min|'|m))?/i;
    const descMatch = intervalRe.exec(description);
    const titleMatch = intervalRe.exec(combinedText);
    const intervalMatch = descMatch && descMatch[3] ? descMatch : descMatch || titleMatch;
    const explicitPctMatch = /(\d{2,3})\s*%\s*(?:av\s*)?ftp/i.exec(combinedText);

    if (intervalMatch) {
      const repeat = Math.max(1, Number(intervalMatch[1]));
      const onSec = Number(intervalMatch[2]) * 60;
      const pct = intervalMatch[3]
        ? Number(intervalMatch[3]) / 100
        : explicitPctMatch
          ? Number(explicitPctMatch[1]) / 100
          : inferPctFromTextOrZone(combinedText);
      const offSec = intervalMatch[4]
        ? Number(intervalMatch[4]) * 60
        : Math.max(60, Math.round(onSec * 0.5));

      const setTotalSec = repeat * onSec + (repeat - 1) * offSec;
      const remainingSec = Math.max(300, totalSec - setTotalSec);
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
      const targetPct = inferPctFromTextOrZone(combinedText);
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
  });
}

export const BUILT_IN_WORKOUTS = [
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
    id: 'builtin-freeride',
    title: 'Fri Körning (Manuellt Motstånd)',
    description: 'Styr motstånd/lutning fritt på din Wahoo KICKR medan puls och effekt spelas in.',
    source: 'library',
    rawBlocks: [
      { type: 'freeride', label: 'Fri körning', durationSec: 3600, powerStartPct: 0.65, powerEndPct: 0.65, freeRide: true },
    ],
  }),
];
