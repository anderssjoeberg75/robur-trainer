import {
  normalizeRoburPlannedWorkout,
  isValidHrZones,
  computeLocalHrZones,
} from './workout-parser.js';
import { formatRoburActivityPayload } from './workout-analytics.js';
import { localDateString, detailToText } from './format.js';
import { sanitizeSessionCookie } from './robur-auth-service.js';

const DEFAULT_BASE_URL = 'https://app.roburformaai.app/api/v1/external';

function timeoutSignal(ms = 30_000) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export function isCyclingOrEnduranceSession(item) {
  if (!item || typeof item !== 'object') return false;
  const kind = String(
    item.sport || item.activity_type || item.type || item.category || ''
  ).toLowerCase();
  const title = String(item.title || item.name || '').toLowerCase();

  // 1. If sport/type is explicitly cycling/indoor trainer, always keep regardless of title words (#49)
  if (/cycl|bike|ride|cykel|spin|trainer|zwift|virtual/.test(kind)) {
    return true;
  }

  // 2. Reject explicit non-cycling sports (#27, #49)
  if (
    /run|löp|jogg|swim|sim(ning|pass)?\b|walk|promenad|hik|vandr|row|rodd|\bski|skid|strength|styrk|gym|hevy|yoga|mobility|rörlighet|pilates|stretching/.test(
      kind
    )
  ) {
    return false;
  }

  // 3. Only inspect title when sport/kind is empty or generic ("cardio"/"endurance")
  if (!kind) {
    if (
      /\b(löpning|löppass|running|simning|simpass|swimming|roddpass|styrkepass|helkropp|gym|hevy|yoga|pilates|stretching)\b/.test(
        title
      ) ||
      /strength|styrk/.test(title)
    ) {
      return false;
    }
    return true;
  }

  return /cardio|endurance|kondition|vo2|threshold/.test(`${kind} ${title}`);
}

function extractNumber(obj, paths) {
  for (const path of paths) {
    const parts = path.split('.');
    let cur = obj;
    for (const p of parts) {
      cur = cur?.[p];
    }
    const num = Number(cur);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

export class RoburFormaClient {
  constructor({
    apiKey = '',
    sessionCookie = '',
    baseUrl = DEFAULT_BASE_URL,
    fetchFn = globalThis.fetch,
  } = {}) {
    this.setApiKey(apiKey);
    this.sessionCookie = sanitizeSessionCookie(sessionCookie);
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = fetchFn;
  }

  setApiKey(rawKey) {
    const cleaned = String(rawKey || '')
      .trim()
      .replace(/^Bearer\s+/i, '');
    this.apiKey = cleaned;
  }

  _headers() {
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (!this.apiKey && !cleanCookie) {
      throw new Error('Du är inte inloggad på RoburformaAI ännu.');
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'sv',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (cleanCookie) {
      headers.Cookie = cleanCookie;
    }
    return headers;
  }

  async _request(path, { method = 'GET', body, timeoutMs = 30_000 } = {}) {
    const url = `${this.baseUrl}${path}`;
    let res;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: this._headers(),
        body: body ? JSON.stringify(body) : undefined,
        signal: timeoutSignal(timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error(
          'Anslutningen till RoburformaAI tog för lång tid (timeout). Kontrollera din internetanslutning.'
        );
      }
      throw err;
    }

    if (res.status === 401 || res.status === 403) {
      let detail = '';
      try {
        const errJson = await res.json();
        const txt = detailToText(errJson?.detail);
        detail = txt ? ` (${txt})` : '';
      } catch {
        // ignore
      }
      throw new Error(
        `Din inloggning mot RoburformaAI har gått ut eller nekades (HTTP ${res.status})${detail}. Logga in på nytt med e-post och lösenord.`
      );
    }

    return res;
  }

  async checkStatus() {
    const res = await this._request('/status');
    if (!res.ok) {
      throw new Error(`Kunde inte verifiera API-nyckel (HTTP ${res.status}).`);
    }
    const data = await res.json();
    const scopes = Array.isArray(data.scopes)
      ? data.scopes
      : typeof data.scope === 'string'
        ? data.scope.split(/[\s,]+/)
        : ['read'];
    return {
      valid: data.valid !== false,
      scopes,
      hasWriteScope: scopes.includes('write') || data.can_write === true,
      expiresAt: data.expires_at || data.expiresAt || null,
      raw: data,
    };
  }

  async syncAthleteAndWorkouts({
    days = 14,
    fallbackFtp = 200,
    fallbackProfile = {},
  } = {}) {
    const fbFtp = Number(fallbackProfile.ftpWatts) || Number(fallbackFtp) || 200;
    const fbWeight = Number(fallbackProfile.weightKg) || 78;
    const fbMaxHr = Number(fallbackProfile.maxHr) || 186;
    const fbRestingHr = Number(fallbackProfile.restingHr) || 55;

    const [profileRes, hrRes, planRes, summaryRes] = await Promise.all([
      this._request('/profile'),
      this._request('/heart-rate-zones').catch(() => ({ ok: false, status: 0 })),
      this._request(`/training-plan?days=${Math.max(1, Math.min(28, days))}`),
      this._request('/summary?days=7').catch(() => ({ ok: false, status: 0 })),
    ]);

    if (!profileRes.ok) {
      throw new Error(
        `Kunde inte synka atletprofil från RoburformaAI (HTTP ${profileRes.status}). Din lokala profil har behållits.`
      );
    }
    if (!planRes.ok) {
      throw new Error(
        `Kunde inte hämta träningsplan från RoburformaAI (HTTP ${planRes.status}).`
      );
    }

    const profileData = await profileRes.json();
    const hrData = hrRes.ok ? await hrRes.json().catch(() => ({})) : {};
    const planData = await planRes.json();
    const summaryData = summaryRes.ok ? await summaryRes.json().catch(() => ({})) : {};

    const remoteFtp = extractNumber(profileData, [
      'cycling_ftp',
      'ftp',
      'cycling_ftp_w',
      'profile.cycling_ftp',
      'profile.ftp',
      'biometrics.cycling_ftp',
      'biometrics.ftp',
    ]);
    const remoteWeight = extractNumber(profileData, [
      'weight_kg',
      'profile.weight_kg',
      'biometrics.weight_kg',
    ]);
    const remoteMaxHr =
      extractNumber(hrData, ['max_hr', 'maxHr']) ||
      extractNumber(profileData, ['max_hr', 'profile.max_hr']);
    const remoteRestingHr =
      extractNumber(hrData, ['resting_hr', 'restingHr']) ||
      extractNumber(profileData, ['resting_hr', 'profile.resting_hr']);

    const ftpWatts = remoteFtp || fbFtp;
    const weightKg = remoteWeight || fbWeight;
    const maxHr = remoteMaxHr || fbMaxHr;
    const restingHr = remoteRestingHr || fbRestingHr;

    const rawZones = Array.isArray(hrData.zones)
      ? hrData.zones
      : Array.isArray(hrData.heart_rate_zones)
        ? hrData.heart_rate_zones
        : null;

    const candidateZones =
      rawZones && rawZones.length >= 5
        ? rawZones.slice(0, 5).map((z, idx) => ({
            zone: z?.zone || idx + 1,
            name: z?.name || `Z${idx + 1}`,
            min_bpm: Number(z?.min_bpm ?? z?.min ?? z?.low ?? 0),
            max_bpm: Number(z?.max_bpm ?? z?.max ?? z?.high ?? maxHr),
          }))
        : null;

    const hasRemoteHrZones = isValidHrZones(candidateZones);
    const hrZones = hasRemoteHrZones
      ? candidateZones
      : computeLocalHrZones(maxHr, restingHr);

    const candidateSessions =
      planData?.sessions ||
      planData?.planned_workouts ||
      planData?.workouts ||
      planData?.plan ||
      planData?.items ||
      (Array.isArray(planData) ? planData : []);
    const rawSessions = Array.isArray(candidateSessions) ? candidateSessions : [];

    // Isolate per-workout parsing errors so one bad planned session never aborts sync (#49)
    const plannedWorkouts = [];
    const skippedWorkouts = [];
    for (const item of rawSessions) {
      if (!item || item.status === 'done' || item.status === 'skipped_illness') continue;
      if (!isCyclingOrEnduranceSession(item)) continue;
      try {
        plannedWorkouts.push(normalizeRoburPlannedWorkout(item, ftpWatts));
      } catch (err) {
        skippedWorkouts.push({
          title: item?.title || item?.name || 'Namnlöst pass',
          reason: err?.message || 'Kunde inte tolkas',
        });
      }
    }

    const summaryDays =
      summaryData.days ||
      summaryData.summary ||
      summaryData.metrics ||
      (Array.isArray(summaryData) ? summaryData : []);
    const latestDay =
      Array.isArray(summaryDays) && summaryDays.length > 0
        ? summaryDays[summaryDays.length - 1]
        : summaryData;

    const readiness = {
      hrv: extractNumber(latestDay, ['hrv', 'hrv_ms']),
      restingHr: extractNumber(latestDay, ['resting_hr', 'rhr']) || restingHr,
      bodyBattery: extractNumber(latestDay, ['body_battery', 'readiness_score']),
      sleepHours: extractNumber(latestDay, ['sleep_hours', 'sleep_duration_hours']),
      warning: !summaryRes.ok,
    };

    const goal =
      profileData?.profile?.primary_goal ||
      profileData?.primary_goal ||
      profileData?.goal ||
      fallbackProfile.primaryGoal ||
      null;

    return {
      athlete: {
        ftpWatts,
        weightKg,
        maxHr,
        restingHr,
        primaryGoal: goal,
      },
      providedFields: {
        ftpWatts: Boolean(remoteFtp),
        weightKg: Boolean(remoteWeight),
        maxHr: Boolean(remoteMaxHr),
        restingHr: Boolean(remoteRestingHr),
        hrZones: hasRemoteHrZones,
      },
      hrZones,
      hasRemoteHrZones,
      readiness,
      readinessWarning: !summaryRes.ok,
      plannedWorkouts,
      skippedWorkouts,
    };
  }

  async uploadCompletedWorkout({
    summary,
    workoutTitle,
    rpe = 7,
    userComment = '',
    date = localDateString(),
  }) {
    const { strict, extended } = formatRoburActivityPayload({
      summary,
      workoutTitle,
      rpe,
      userComment,
      date,
    });

    let res = await this._request('/activities', {
      method: 'POST',
      body: extended,
      timeoutMs: 45_000,
    });

    if (res.status === 422 || res.status === 400) {
      res = await this._request('/activities', {
        method: 'POST',
        body: strict,
        timeoutMs: 45_000,
      });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Kunde inte spara passet till RoburformaAI (HTTP ${res.status}): ${errText}`
      );
    }

    return res.json();
  }
}

export function generatePostWorkoutCoaching({ summary, readiness = {} }) {
  const insights = [];

  let headline = 'Väl genomfört trainerpass!';
  if (summary.intensityFactor >= 0.95) {
    headline = 'Högintensivt tröskel-/VO2max-pass med stark belastning';
  } else if (summary.intensityFactor >= 0.82) {
    headline = 'Effektivt Tempo / Sweet Spot-pass med hög aerob stimulans';
  } else if (summary.intensityFactor >= 0.65) {
    headline = 'Stabilt aerobt distanspass i uthållighetszon';
  } else {
    headline = 'Kontrollerat återhämtningspass med låg systemstress';
  }

  insights.push(
    `Belastning: Load/TSS ${summary.tss} (IF ${summary.intensityFactor}) med Weighted/Normalized Power ${summary.normalizedPowerWatts} W (snitt ${summary.avgPowerWatts} W).`
  );

  const targetedBlocks = (summary.blockSplits || []).filter(
    (b) => b.compliancePct != null
  );
  if (targetedBlocks.length > 0) {
    const avgComp = Math.round(
      targetedBlocks.reduce((acc, b) => acc + b.compliancePct, 0) /
        targetedBlocks.length
    );
    insights.push(
      `Intervallprecision: Du höll i snitt ${avgComp}% av målwatten över ${targetedBlocks.length} styrda block på din trainer.`
    );
  }

  if (summary.avgHrBpm) {
    if (summary.aerobicDecouplingPct != null) {
      if (summary.aerobicDecouplingPct <= 5.0) {
        insights.push(
          `Stark aerob uthållighet: Pulsdriften (Pw:Hr) var låga ${summary.aerobicDecouplingPct}% (< 5% indikerar god aerob hållbarhet vid snittpuls ${summary.avgHrBpm} bpm).`
        );
      } else {
        insights.push(
          `Märkbar pulsdrift (Pw:Hr ${summary.aerobicDecouplingPct}% > 5%): Pulsen steg i förhållande till effekten under andra halvan (max ${summary.maxHrBpm} bpm) – säkerställ kylning/fläkt och vätskeintag.`
        );
      }
    } else {
      insights.push(
        `Hjärtfrekvens: Snittpuls ${summary.avgHrBpm} bpm (max ${summary.maxHrBpm} bpm)${
          summary.wattsPerBpm ? `, effektivitet ${summary.wattsPerBpm} W/bpm` : ''
        }.`
      );
    }
  }

  // #56: Never claim the ride is already synced before dispatch completes
  if (readiness?.bodyBattery || readiness?.hrv) {
    const parts = [];
    if (readiness.hrv) parts.push(`HRV ${readiness.hrv} ms`);
    if (readiness.bodyBattery) parts.push(`Body Battery ${readiness.bodyBattery}`);
    insights.push(
      `Återhämtningskontext (från RoburformaAI): Ingångsstatus ${parts.join(', ')}. Se synkpanelen intill för aktuell överföringsstatus till din 14-dagarsplan.`
    );
  } else {
    insights.push(
      `Passet har full 1 Hz effekt-, puls- och intervalldata — redo för .TCX-export samt synkning till Strava och/eller RoburformaAI.`
    );
  }

  return {
    headline,
    insights,
  };
}
