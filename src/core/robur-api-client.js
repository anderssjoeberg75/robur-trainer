import { normalizeRoburPlannedWorkout } from './workout-parser.js';
import { formatRoburActivityPayload } from './workout-analytics.js';

const DEFAULT_BASE_URL = 'https://app.roburformaai.app/api/v1/external';

function buildDefaultHrZones(maxHr = 186, restingHr = 55) {
  const reserve = Math.max(40, maxHr - restingHr);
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
    min_bpm: Math.round(restingHr + reserve * lo),
    max_bpm: Math.round(restingHr + reserve * hi),
  }));
}

function isCyclingOrEnduranceSession(item) {
  const kind = String(
    item.sport || item.activity_type || item.type || item.category || ''
  ).toLowerCase();
  const title = String(item.title || item.name || '').toLowerCase();
  if (
    /strength|styrk|gym|hevy|yoga|mobility|rörlighet|pilates|stretching/.test(
      `${kind} ${title}`
    )
  ) {
    return false;
  }
  if (!kind) return true;
  return /cycl|bike|ride|cykel|spin|trainer|zwift|virtual|cardio|endurance|kondition|vo2|threshold/.test(
    `${kind} ${title}`
  );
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
    this.sessionCookie = String(sessionCookie || '').trim();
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
    if (!this.apiKey && !this.sessionCookie) {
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
    if (this.sessionCookie) {
      headers.Cookie = this.sessionCookie;
    }
    return headers;
  }

  async _request(path, { method = 'GET', body } = {}) {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchFn(url, {
      method,
      headers: this._headers(),
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 || res.status === 403) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = errJson?.detail ? ` (${errJson.detail})` : '';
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

  async syncAthleteAndWorkouts({ days = 14, fallbackFtp = 200 } = {}) {
    const [profileRes, hrRes, planRes, summaryRes] = await Promise.all([
      this._request('/profile'),
      this._request('/heart-rate-zones'),
      this._request(`/training-plan?days=${Math.max(1, Math.min(28, days))}`),
      this._request('/summary?days=7'),
    ]);

    const profileData = profileRes.ok ? await profileRes.json() : {};
    const hrData = hrRes.ok ? await hrRes.json() : {};
    const planData = planRes.ok ? await planRes.json() : {};
    const summaryData = summaryRes.ok ? await summaryRes.json() : {};

    const ftpWatts =
      extractNumber(profileData, [
        'cycling_ftp',
        'ftp',
        'cycling_ftp_w',
        'profile.cycling_ftp',
        'profile.ftp',
        'biometrics.cycling_ftp',
        'biometrics.ftp',
      ]) || fallbackFtp;

    const weightKg =
      extractNumber(profileData, [
        'weight_kg',
        'profile.weight_kg',
        'biometrics.weight_kg',
      ]) || 78;

    const maxHr =
      extractNumber(hrData, ['max_hr', 'maxHr']) ||
      extractNumber(profileData, ['max_hr', 'profile.max_hr']) ||
      186;

    const restingHr =
      extractNumber(hrData, ['resting_hr', 'restingHr']) ||
      extractNumber(profileData, ['resting_hr', 'profile.resting_hr']) ||
      55;

    const rawZones = Array.isArray(hrData.zones)
      ? hrData.zones
      : Array.isArray(hrData.heart_rate_zones)
        ? hrData.heart_rate_zones
        : null;

    const hrZones =
      rawZones && rawZones.length >= 5
        ? rawZones.slice(0, 5).map((z, idx) => ({
            zone: z.zone || idx + 1,
            name: z.name || `Z${idx + 1}`,
            min_bpm: Number(z.min_bpm ?? z.min ?? z.low ?? 0),
            max_bpm: Number(z.max_bpm ?? z.max ?? z.high ?? maxHr),
          }))
        : buildDefaultHrZones(maxHr, restingHr);

    const rawSessions =
      planData.sessions ||
      planData.planned_workouts ||
      planData.workouts ||
      planData.plan ||
      planData.items ||
      (Array.isArray(planData) ? planData : []);

    const plannedWorkouts = rawSessions
      .filter((item) => item && item.status !== 'done' && item.status !== 'skipped_illness')
      .filter(isCyclingOrEnduranceSession)
      .map((item) => normalizeRoburPlannedWorkout(item, ftpWatts));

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
    };

    const goal =
      profileData?.profile?.primary_goal ||
      profileData?.primary_goal ||
      profileData?.goal ||
      null;

    return {
      athlete: {
        ftpWatts,
        weightKg,
        maxHr,
        restingHr,
        primaryGoal: goal,
      },
      hrZones,
      readiness,
      plannedWorkouts,
    };
  }

  async uploadCompletedWorkout({
    summary,
    workoutTitle,
    rpe = 7,
    userComment = '',
    date = new Date().toISOString().slice(0, 10),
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
    });

    if (res.status === 422 || res.status === 400) {
      res = await this._request('/activities', {
        method: 'POST',
        body: strict,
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

  // 1. Intensity & Load headline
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

  // 2. Interval compliance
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

  // 3. Heart rate & Aerobic decoupling (Pw:Hr)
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

  // 4. Readiness context from RoburformaAI
  if (readiness?.bodyBattery || readiness?.hrv) {
    const parts = [];
    if (readiness.hrv) parts.push(`HRV ${readiness.hrv} ms`);
    if (readiness.bodyBattery) parts.push(`Body Battery ${readiness.bodyBattery}`);
    insights.push(
      `Återhämtningskontext (från RoburformaAI): Ingångsstatus ${parts.join(', ')}. Passet är synkat till din aktivitetslogg där AI-coachen nu kan djupanalysera passet mot din 14-dagarsplan.`
    );
  } else {
    insights.push(
      `Passet är sparat lokalt med full 1 Hz effekt-, puls- och intervalldata — redo att exporteras som .TCX eller skickas till Strava och/eller RoburformaAI.`
    );
  }

  return {
    headline,
    insights,
  };
}
