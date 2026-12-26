import {
  normalizeRoburPlannedWorkout,
  parseZwoWorkout,
  isValidHrZones,
  computeLocalHrZones,
} from './workout-parser.js';
import { formatRoburActivityPayload } from './workout-analytics.js';
import { localDateString, detailToText, toNetworkError } from './format.js';
import {
  sanitizeSessionCookie,
  normalizeUserPayload,
} from './robur-auth-service.js';

const DEFAULT_BASE_URL = 'https://app.roburformaai.app/api/v1/external';
const DEFAULT_ORIGIN = 'https://app.roburformaai.app';

function timeoutSignal(ms = 30_000) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

function resolveOrigin(baseUrl) {
  try {
    return new URL(String(baseUrl || DEFAULT_BASE_URL)).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

export function isCyclingOrEnduranceSession(item) {
  if (!item || typeof item !== 'object') return false;
  if (String(item.session_type || '').toLowerCase() === 'rest') return false;

  const kind = String(
    item.sport || item.activity_type || item.type || item.category || ''
  ).toLowerCase();
  const title = String(item.title || item.name || '').toLowerCase();

  // 1. If sport/type is explicitly cycling, always keep regardless of title words (#49)
  if (/cycl|bike|cykel|spin|zwift|virtual[_ ]?ride|\bride\b|_ride/.test(kind)) {
    return true;
  }

  // 2. Reject explicit non-cycling sports (#27, #49)
  if (
    /run|löp|jogg|swim|sim(ning|pass)?\b|walk|promenad|hik|vandr|row|rodd|\bski|skid|strength|styrk|gym|hevy|yoga|mobility|rörlighet|pilates|stretching|rest|vila/.test(
      kind
    )
  ) {
    return false;
  }

  // 3. Generic words that also occur in other sports, e.g. VirtualRun (#70)
  if (/virtual|trainer|ride/.test(kind)) return true;

  // 4. Only inspect title when sport/kind is empty or generic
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

  // 5. The kind is a training type ('tempo', 'interval'), so the title decides the sport (#70, #99)
  if (/cykel|cycl|bike|trainer|zwift/.test(title)) return true;
  if (/löp|\brun|simn|simpass|\bswim|rodd|styrk|strength|gym|yoga|pilates|promenad|vandr/.test(title)) {
    return false;
  }
  return /cardio|endurance|kondition|vo2|threshold/.test(`${kind} ${title}`);
}

/** True when a session is dated today..today+days, or has no date at all (#68). */
export function isWithinPlanWindow(item, days = 14, now = new Date()) {
  const date = String(item?.date || item?.scheduled_date || '').slice(0, 10);
  if (!date) return true;
  const end = new Date(now);
  end.setDate(end.getDate() + Math.max(1, Math.min(28, Number(days) || 14)));
  return date >= localDateString(now) && date <= localDateString(end);
}

export function sortByScheduledDate(workouts) {
  return [...workouts].sort((a, b) =>
    String(a.scheduledDate || '9999').localeCompare(String(b.scheduledDate || '9999'))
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

function parseCandidateZones(rawZones, maxHr) {
  if (!Array.isArray(rawZones) || rawZones.length < 5) return null;
  const candidate = rawZones.slice(0, 5).map((z, idx) => ({
    zone: z?.zone || idx + 1,
    name: z?.name || `Z${idx + 1}`,
    min_bpm: Number(z?.min_bpm ?? z?.min ?? z?.low ?? 0),
    max_bpm: Number(z?.max_bpm ?? z?.max ?? z?.high ?? maxHr),
  }));
  return isValidHrZones(candidate) ? candidate : null;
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
    this.origin = resolveOrigin(this.baseUrl);
    this.fetchFn =
      fetchFn === globalThis.fetch && typeof globalThis.fetch === 'function'
        ? (...args) => globalThis.fetch(...args)
        : fetchFn;
  }

  setApiKey(rawKey) {
    const cleaned = String(rawKey || '')
      .trim()
      .replace(/^Bearer\s+/i, '');
    this.apiKey = cleaned;
  }

  _headers(extra = {}) {
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (!this.apiKey && !cleanCookie) {
      throw new Error('Du är inte inloggad på RoburformaAI ännu.');
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'sv',
      Origin: this.origin,
      Referer: `${this.origin}/`,
      ...extra,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (cleanCookie) {
      headers.Cookie = cleanCookie;
    }
    return headers;
  }

  async _fetchUrl(url, { method = 'GET', body, timeoutMs = 30_000, headersExtra = {} } = {}) {
    let res;
    try {
      const fn = this.fetchFn;
      res = await fn(url, {
        method,
        headers: this._headers(headersExtra),
        body: body ? JSON.stringify(body) : undefined,
        signal: timeoutSignal(timeoutMs),
      });
    } catch (err) {
      throw toNetworkError(err);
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

  async _request(path, opts = {}) {
    return this._fetchUrl(`${this.baseUrl}${path}`, opts);
  }

  async _requestOrigin(originPath, opts = {}) {
    return this._fetchUrl(`${this.origin}${originPath}`, opts);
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

  async _syncViaSessionCookie({ days = 14, fallbackFtp = 200, fallbackProfile = {} } = {}) {
    const fbFtp = Number(fallbackProfile.ftpWatts) || Number(fallbackFtp) || 200;

    const [meRes, thresholdsRes, summaryRes, sessionsRes] = await Promise.all([
      this._requestOrigin('/api/auth/me'),
      this._requestOrigin('/api/analytics/thresholds').catch(() => ({ ok: false, status: 0 })),
      this._requestOrigin('/api/dashboard/summary?days=7').catch(() => ({ ok: false, status: 0 })),
      this._requestOrigin('/api/training/sessions'),
    ]);

    if (!meRes.ok) {
      throw new Error(
        `Kunde inte hämta profil från RoburformaAI (HTTP ${meRes.status}).`
      );
    }
    if (!sessionsRes.ok) {
      throw new Error(
        `Kunde inte hämta träningsplan från RoburformaAI (HTTP ${sessionsRes.status}).`
      );
    }

    const meData = await meRes.json();
    const thresholdsData = thresholdsRes.ok ? await thresholdsRes.json().catch(() => ({})) : {};
    const summaryData = summaryRes.ok ? await summaryRes.json().catch(() => ({})) : {};
    const sessionsPayload = await sessionsRes.json();

    const normalizedUser = normalizeUserPayload(meData, fbFtp, fallbackProfile);
    const thresholdFtp = extractNumber(thresholdsData, [
      'cycling.ftp',
      'cycling.eftp',
      'cycling.cp',
      'ftp',
    ]);
    const profileFtp = extractNumber(meData, [
      'profile.cycling_ftp',
      'profile.ftp',
      'cycling_ftp',
    ]);
    const ftpWatts = profileFtp || thresholdFtp || normalizedUser.athlete.ftpWatts;
    const weightKg = normalizedUser.athlete.weightKg;
    const maxHr = normalizedUser.athlete.maxHr;
    const restingHr = normalizedUser.athlete.restingHr;

    const candidateZones =
      parseCandidateZones(
        summaryData?.hr_zones ||
          summaryData?.heart_rate_zones ||
          meData?.profile?.hr_zones,
        maxHr
      );
    const hasRemoteHrZones = Boolean(candidateZones);
    const hrZones = candidateZones || computeLocalHrZones(maxHr, restingHr);

    const rawSessions = Array.isArray(sessionsPayload)
      ? sessionsPayload
      : Array.isArray(sessionsPayload?.sessions)
        ? sessionsPayload.sessions
        : [];

    const plannedWorkouts = [];
    const skippedWorkouts = [];

    for (const item of rawSessions) {
      if (!item || item.status === 'done' || item.status === 'skipped_illness') continue;
      if (!isCyclingOrEnduranceSession(item)) continue;
      if (!isWithinPlanWindow(item, days)) continue;

      const sessionUuid = item.uuid || item.id || null;
      const isExplicitCycling =
        String(item.sport || '').toLowerCase() === 'cycling' && Boolean(sessionUuid);

      try {
        let builtWorkout = null;
        if (isExplicitCycling) {
          const zwoRes = await this._requestOrigin(
            `/api/cycling/session/${encodeURIComponent(String(sessionUuid))}/zwo`,
            { headersExtra: { Accept: 'application/xml, text/xml, */*' } }
          ).catch(() => null);
          if (zwoRes && zwoRes.ok) {
            const zwoXml = await zwoRes.text();
            try {
              builtWorkout = parseZwoWorkout(zwoXml, {
                id: `robur-${sessionUuid}`,
                source: 'roburformaai',
              });
              builtWorkout.title = item.title || builtWorkout.title;
              builtWorkout.why = item.why || item.rationale || '';
              builtWorkout.scheduledDate = item.date || item.scheduled_date || null;
            } catch {
              builtWorkout = null; // Unreadable ZWO: build from the plan's own blocks below (#68)
            }
          }
        }
        if (!builtWorkout) {
          builtWorkout = normalizeRoburPlannedWorkout(item, ftpWatts);
        }
        plannedWorkouts.push(builtWorkout);
      } catch (err) {
        skippedWorkouts.push({
          title: item?.title || item?.name || 'Namnlöst pass',
          reason: err?.message || 'Kunde inte tolkas',
        });
      }
    }

    const summaryDays =
      summaryData?.days ||
      summaryData?.summary ||
      summaryData?.metrics ||
      [];
    const latestDay =
      summaryData?.latest ||
      (Array.isArray(summaryDays) && summaryDays.length > 0
        ? summaryDays[summaryDays.length - 1]
        : summaryData);

    const readiness = {
      hrv: extractNumber(latestDay, ['hrv', 'hrv_ms']),
      restingHr: extractNumber(latestDay, ['resting_hr', 'rhr']) || restingHr,
      bodyBattery: extractNumber(latestDay, ['body_battery', 'readiness_score']),
      sleepHours: extractNumber(latestDay, ['sleep_hours', 'sleep_duration_hours']),
      warning: !summaryRes.ok,
    };

    return {
      athlete: {
        ftpWatts,
        weightKg,
        maxHr,
        maxHrSource: normalizedUser.athlete.maxHrSource,
        restingHr,
        primaryGoal: normalizedUser.athlete.primaryGoal,
      },
      providedFields: {
        ftpWatts: Boolean(profileFtp || thresholdFtp),
        weightKg: Boolean(meData?.profile?.weight_kg || meData?.weight_kg),
        maxHr: Boolean(meData?.profile?.max_hr || meData?.max_hr),
        restingHr: Boolean(meData?.profile?.resting_hr || meData?.resting_hr),
        hrZones: hasRemoteHrZones,
      },
      hrZones,
      hasRemoteHrZones,
      readiness,
      readinessWarning: !summaryRes.ok,
      plannedWorkouts: sortByScheduledDate(plannedWorkouts),
      skippedWorkouts,
    };
  }

  async syncAthleteAndWorkouts({
    days = 14,
    fallbackFtp = 200,
    fallbackProfile = {},
  } = {}) {
    // When logged in directly via email/password session cookie (no API key), use native session endpoints!
    if (!this.apiKey && sanitizeSessionCookie(this.sessionCookie)) {
      return this._syncViaSessionCookie({ days, fallbackFtp, fallbackProfile });
    }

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

    const candidateZones = parseCandidateZones(
      Array.isArray(hrData.zones)
        ? hrData.zones
        : Array.isArray(hrData.heart_rate_zones)
          ? hrData.heart_rate_zones
          : null,
      maxHr
    );
    const hasRemoteHrZones = Boolean(candidateZones);
    const hrZones = candidateZones || computeLocalHrZones(maxHr, restingHr);

    const candidateSessions =
      planData?.sessions ||
      planData?.planned_workouts ||
      planData?.workouts ||
      planData?.plan ||
      planData?.items ||
      (Array.isArray(planData) ? planData : []);
    const rawSessions = Array.isArray(candidateSessions) ? candidateSessions : [];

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
        maxHrSource: remoteMaxHr ? 'remote' : fallbackProfile.maxHrSource || 'user',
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
      plannedWorkouts: sortByScheduledDate(plannedWorkouts),
      skippedWorkouts,
    };
  }

  async uploadCompletedWorkout({
    summary,
    workoutTitle,
    rpe = 7,
    userComment = '',
    date = localDateString(),
    startTime = '12:00',
    clientActivityId = null,
  }) {
    const { strict, extended } = formatRoburActivityPayload({
      summary,
      workoutTitle,
      rpe,
      userComment,
      date,
      startTime,
      clientActivityId,
    });

    const useSessionEndpoint = !this.apiKey && Boolean(sanitizeSessionCookie(this.sessionCookie));
    const sendFn = (bodyPayload) =>
      useSessionEndpoint
        ? this._requestOrigin('/api/activities/manual', {
            method: 'POST',
            body: bodyPayload,
            timeoutMs: 45_000,
          })
        : this._request('/activities', {
            method: 'POST',
            body: bodyPayload,
            timeoutMs: 45_000,
          });

    let res = await sendFn(extended);

    if (res.status === 422 || res.status === 400) {
      res = await sendFn(strict);
    }

    if (!res.ok) {
      // Show a structured reason only, never a raw HTML error page (#81)
      const errJson = await res.json().catch(() => null);
      const detail = detailToText(errJson?.detail).slice(0, 200);
      throw new Error(
        `Kunde inte spara passet till RoburformaAI (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`
      );
    }

    // Passet är redan sparat här; ett tomt svar får inte räknas som fel (#107)
    return (await res.json().catch(() => null)) || {};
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
