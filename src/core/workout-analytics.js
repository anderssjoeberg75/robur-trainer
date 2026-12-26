import { POWER_ZONES, classifyPowerZone } from './workout-parser.js';
import { localDateString } from './format.js';

/**
 * Post-workout physiological analyzer, RoburformaAI payload formatter,
 * and Garmin/Strava-compatible 1 Hz .tcx XML exporter (XSD-valid with pause track splitting).
 */

export function computeNormalizedPower(powerSeries) {
  if (!powerSeries || powerSeries.length === 0) return 0;
  if (powerSeries.length < 30) {
    const avg = powerSeries.reduce((a, b) => a + b, 0) / powerSeries.length;
    return Math.round(avg);
  }
  let rollingSum = 0;
  const rolling30Fourth = [];
  for (let i = 0; i < powerSeries.length; i++) {
    rollingSum += powerSeries[i];
    if (i >= 30) rollingSum -= powerSeries[i - 30];
    if (i >= 29) {
      const avg30 = rollingSum / 30;
      rolling30Fourth.push(Math.pow(avg30, 4));
    }
  }
  const meanFourth =
    rolling30Fourth.reduce((a, b) => a + b, 0) / rolling30Fourth.length;
  return Math.round(Math.pow(meanFourth, 0.25));
}

export function classifyHrZoneIndex(bpm, hrZones = []) {
  if (!bpm || bpm <= 0 || !Array.isArray(hrZones) || hrZones.length === 0) {
    return null;
  }
  for (let i = 0; i < hrZones.length; i++) {
    const z = hrZones[i];
    const max = Number(z.max_bpm ?? z.max ?? z.high ?? Infinity);
    if (bpm <= max || i === hrZones.length - 1) {
      return i;
    }
  }
  return hrZones.length - 1;
}

export function analyzeCompletedSession({
  samples = [],
  workout,
  ftpWatts = 200,
  hrZones = [],
}) {
  const durationSec = samples.length;
  const ftp = Math.max(50, Number(ftpWatts) || 200);

  if (durationSec === 0) {
    return {
      durationSec: 0,
      durationMinutes: 0,
      distanceMeters: 0,
      avgPowerWatts: 0,
      maxPowerWatts: 0,
      normalizedPowerWatts: 0,
      intensityFactor: 0,
      tss: 0,
      workKj: 0,
      caloriesKcal: 0,
      avgHrBpm: null,
      maxHrBpm: null,
      avgCadenceRpm: null,
      aerobicDecouplingPct: null,
      wattsPerBpm: null,
      hrZoneSeconds: [0, 0, 0, 0, 0],
      powerZoneSeconds: Array(POWER_ZONES.length).fill(0),
      blockSplits: [],
    };
  }

  const powers = samples.map((s) => Number(s.powerWatts) || 0);
  const validHrs = samples
    .map((s) => s.heartRateBpm)
    .filter((hr) => hr != null && hr > 0);
  const validCadences = samples
    .map((s) => s.cadenceRpm)
    .filter((c) => c != null && c > 0);

  const totalJoules = powers.reduce((a, b) => a + b, 0);
  const workKj = Math.round(totalJoules / 1000);
  const caloriesKcal = Math.max(1, Math.round(workKj * 1.02));

  const avgPowerWatts = Math.round(totalJoules / durationSec);
  const maxPowerWatts = Math.max(...powers);
  const normalizedPowerWatts = computeNormalizedPower(powers);
  const intensityFactor = Number((normalizedPowerWatts / ftp).toFixed(2));
  const tss = Math.round(
    ((durationSec * normalizedPowerWatts * intensityFactor) / (ftp * 3600)) * 100
  );

  const avgHrBpm =
    validHrs.length > 0
      ? Math.round(validHrs.reduce((a, b) => a + b, 0) / validHrs.length)
      : null;
  const maxHrBpm = validHrs.length > 0 ? Math.max(...validHrs) : null;
  const avgCadenceRpm =
    validCadences.length > 0
      ? Math.round(validCadences.reduce((a, b) => a + b, 0) / validCadences.length)
      : null;

  const hrZoneSeconds = [0, 0, 0, 0, 0];
  const powerZoneSeconds = Array(POWER_ZONES.length).fill(0);

  for (const s of samples) {
    const pz = classifyPowerZone((s.powerWatts || 0) / ftp);
    powerZoneSeconds[pz.index - 1] += 1;
    if (s.heartRateBpm) {
      const hzIdx = classifyHrZoneIndex(s.heartRateBpm, hrZones);
      if (hzIdx != null && hzIdx >= 0 && hzIdx < 5) {
        hrZoneSeconds[hzIdx] += 1;
      }
    }
  }

  let aerobicDecouplingPct = null;
  const paired = samples.filter((s) => s.powerWatts > 20 && s.heartRateBpm > 60);
  if (paired.length >= 40) {
    const mid = Math.floor(paired.length / 2);
    const firstHalf = paired.slice(0, mid);
    const secondHalf = paired.slice(mid);
    const ef1 =
      firstHalf.reduce((acc, s) => acc + s.powerWatts, 0) /
      firstHalf.reduce((acc, s) => acc + s.heartRateBpm, 0);
    const ef2 =
      secondHalf.reduce((acc, s) => acc + s.powerWatts, 0) /
      secondHalf.reduce((acc, s) => acc + s.heartRateBpm, 0);
    if (ef1 > 0) {
      aerobicDecouplingPct = Number((((ef1 - ef2) / ef1) * 100).toFixed(1));
    }
  }

  const wattsPerBpm =
    avgHrBpm && avgHrBpm > 0
      ? Number((avgPowerWatts / avgHrBpm).toFixed(2))
      : null;

  const blockSplits = [];
  if (workout?.blocks) {
    for (const b of workout.blocks) {
      const bSamples = samples.filter((s) => s.blockIndex === b.index);
      if (bSamples.length === 0) continue;
      const bAvgW = Math.round(
        bSamples.reduce((acc, s) => acc + s.powerWatts, 0) / bSamples.length
      );
      const bTargets = bSamples
        .map((s) => s.targetWatts)
        .filter((t) => t != null && t > 0);
      const bTargetW =
        bTargets.length > 0
          ? Math.round(bTargets.reduce((a, c) => a + c, 0) / bTargets.length)
          : null;
      const bHrs = bSamples
        .map((s) => s.heartRateBpm)
        .filter((h) => h != null && h > 0);
      const bAvgHr =
        bHrs.length > 0
          ? Math.round(bHrs.reduce((a, c) => a + c, 0) / bHrs.length)
          : null;
      const bMaxHr = bHrs.length > 0 ? Math.max(...bHrs) : null;
      const compliancePct =
        bTargetW && bTargetW > 0 ? Math.round((bAvgW / bTargetW) * 100) : null;

      blockSplits.push({
        label: b.label,
        durationSec: bSamples.length,
        targetWatts: bTargetW,
        avgWatts: bAvgW,
        compliancePct,
        avgHr: bAvgHr,
        maxHr: bMaxHr,
      });
    }
  }

  const distanceMeters = Math.round(
    samples[samples.length - 1]?.distanceMeters || 0
  );

  return {
    durationSec,
    durationMinutes: Math.max(1, Math.round(durationSec / 60)),
    distanceMeters,
    avgPowerWatts,
    maxPowerWatts,
    normalizedPowerWatts,
    intensityFactor,
    tss,
    workKj,
    caloriesKcal,
    avgHrBpm,
    maxHrBpm,
    avgCadenceRpm,
    aerobicDecouplingPct,
    wattsPerBpm,
    hrZoneSeconds,
    powerZoneSeconds,
    blockSplits,
  };
}

function fmtMmSs(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatRoburActivityPayload({
  summary,
  workoutTitle = 'Trainerpass (Wahoo KICKR)',
  rpe = 7,
  userComment = '',
  date = localDateString(),
  startTime = '12:00',
  clientActivityId = null,
}) {
  const lines = [
    `[RoburIndoorCycling • Wahoo KICKR] ${workoutTitle}`,
    `Effekt: Snitt ${summary.avgPowerWatts} W | NP ${summary.normalizedPowerWatts} W | Max ${summary.maxPowerWatts} W | IF ${summary.intensityFactor} | Load/TSS ${summary.tss} | Arbete ${summary.workKj} kJ`,
  ];

  if (summary.avgHrBpm) {
    const driftStr =
      summary.aerobicDecouplingPct != null
        ? ` | Pulsdrift (Pw:Hr) ${summary.aerobicDecouplingPct}%`
        : '';
    lines.push(
      `Puls: Snitt ${summary.avgHrBpm} bpm | Max ${summary.maxHrBpm} bpm${driftStr}${
        summary.wattsPerBpm ? ` | Effektivitet ${summary.wattsPerBpm} W/bpm` : ''
      }`
    );
    const hzParts = summary.hrZoneSeconds
      .map((sec, i) => (sec > 0 ? `Z${i + 1} ${fmtMmSs(sec)}` : null))
      .filter(Boolean);
    if (hzParts.length > 0) {
      lines.push(`Pulszoner: ${hzParts.join(' · ')}`);
    }
  }

  if (summary.avgCadenceRpm) {
    lines.push(`Kadens: Snitt ${summary.avgCadenceRpm} rpm`);
  }

  if (summary.blockSplits?.length > 0) {
    const splitSummary = summary.blockSplits
      .slice(0, 12)
      .map(
        (b) =>
          `${b.label} (${fmtMmSs(b.durationSec)}): ${b.avgWatts}W${
            b.targetWatts ? `/${b.targetWatts}W` : ''
          }${b.avgHr ? ` @ ${b.avgHr} bpm` : ''}`
      )
      .join(' | ');
    lines.push(`Block: ${splitSummary}`);
  }

  if (userComment && userComment.trim()) {
    lines.push(`Kommentar: ${userComment.trim()}`);
  }

  const notes = lines.join('\n').slice(0, 2000);
  const cleanName = String(workoutTitle || 'Trainerpass (Wahoo KICKR)').trim().slice(0, 160) || 'Trainerpass';
  const distanceKm = Number(((Number(summary.distanceMeters) || 0) / 1000).toFixed(2));
  const validStartTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(startTime || ''))
    ? String(startTime)
    : '12:00';

  const strict = {
    activity_type: 'indoor_cycling',
    activity_name: cleanName,
    date,
    start_time: validStartTime,
    duration_minutes: Math.max(1, Number(summary.durationMinutes) || 1),
    distance_km: distanceKm,
    distance_meters: summary.distanceMeters,
    calories: summary.caloriesKcal,
    rpe: Math.max(1, Math.min(10, Math.round(Number(rpe) || 7))),
    notes,
    source: 'RoburIndoorCycling',
    ...(clientActivityId && /^[A-Za-z0-9._:-]{1,64}$/.test(String(clientActivityId))
      ? { client_activity_id: String(clientActivityId) }
      : {}),
  };

  const safeAvgHr =
    summary.avgHrBpm && summary.avgHrBpm >= 30 && summary.avgHrBpm <= 250
      ? Math.round(summary.avgHrBpm)
      : undefined;

  const extended = {
    ...strict,
    ...(safeAvgHr ? { avg_hr: safeAvgHr } : {}),
    max_hr: summary.maxHrBpm,
    power_w: summary.avgPowerWatts,
    weighted_power_w: summary.normalizedPowerWatts,
    cadence: summary.avgCadenceRpm,
  };

  return { strict, extended };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function exportSessionTcx({
  summary,
  samples = [],
  workoutTitle = 'RoburIndoorCycling Ride',
  startedAtIso = new Date().toISOString(),
}) {
  const startMs = Date.parse(startedAtIso) || Date.now();
  const tracks = [];
  let currentTrackPoints = [];
  let prevMs = null;

  samples.forEach((s, idx) => {
    const rawMs = s.timestampIso ? Date.parse(s.timestampIso) : NaN;
    const baseMs = Number.isFinite(rawMs) ? rawMs : startMs + (idx + 1) * 1000;
    const pointMs = prevMs != null ? Math.max(prevMs + 1, baseMs) : baseMs;

    // Split into a new <Track> when a pause gap > 5.5s occurred (#21)
    if (prevMs != null && pointMs - prevMs > 5500 && currentTrackPoints.length > 0) {
      tracks.push(currentTrackPoints);
      currentTrackPoints = [];
    }
    prevMs = pointMs;

    const tIso = new Date(pointMs).toISOString();
    const hrXml = s.heartRateBpm
      ? `<HeartRateBpm><Value>${s.heartRateBpm}</Value></HeartRateBpm>`
      : '';
    const cadXml = s.cadenceRpm != null ? `<Cadence>${s.cadenceRpm}</Cadence>` : '';
    const speedMps = ((s.speedKmh || 0) / 3.6).toFixed(2);

    currentTrackPoints.push(`          <Trackpoint>
            <Time>${tIso}</Time>
            <DistanceMeters>${(s.distanceMeters || 0).toFixed(1)}</DistanceMeters>
            ${hrXml}
            ${cadXml}
            <Extensions>
              <TPX xmlns="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
                <Speed>${speedMps}</Speed>
                <Watts>${s.powerWatts || 0}</Watts>
              </TPX>
            </Extensions>
          </Trackpoint>`);
  });

  if (currentTrackPoints.length > 0) {
    tracks.push(currentTrackPoints);
  }

  const tracksXml =
    tracks.length > 0
      ? tracks.map((pts) => `        <Track>\n${pts.join('\n')}\n        </Track>`).join('\n')
      : '        <Track />';

  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase
  xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"
  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
  <Activities>
    <Activity Sport="Biking">
      <Id>${escapeXml(startedAtIso)}</Id>
      <Lap StartTime="${escapeXml(startedAtIso)}">
        <TotalTimeSeconds>${summary.durationSec}</TotalTimeSeconds>
        <DistanceMeters>${summary.distanceMeters}</DistanceMeters>
        <Calories>${summary.caloriesKcal}</Calories>
        ${summary.avgHrBpm ? `<AverageHeartRateBpm><Value>${summary.avgHrBpm}</Value></AverageHeartRateBpm>` : ''}
        ${summary.maxHrBpm ? `<MaximumHeartRateBpm><Value>${summary.maxHrBpm}</Value></MaximumHeartRateBpm>` : ''}
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
${tracksXml}
      </Lap>
      <Notes>${escapeXml(workoutTitle)}</Notes>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;
}
