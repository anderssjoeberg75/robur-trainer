/**
 * Direct authentication service for https://app.roburformaai.app
 * using email + password (+ TOTP/backup-code 2FA when enabled) — zero manual API keys.
 * Sends required Origin/Referer headers for CSRF validation and handles healthchat_session.
 */

import { detailToText, toNetworkError } from './format.js';

const DEFAULT_ORIGIN = 'https://app.roburformaai.app';
const ALLOWED_COOKIE_NAMES = new Set(['healthchat_session', 'session_token', 'hc_device']);
// RFC 6265 cookie-octets: no control characters, whitespace, quotes, commas, semicolons or backslashes
const COOKIE_VALUE_RE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const PRIMARY_SESSION_NAMES = new Set(['healthchat_session', 'session_token']);
export const AUTO_LOGIN_KEY_NAME = 'RoburIndoorCycling (Auto-inloggning)';
const LEGACY_AUTO_LOGIN_KEY_NAMES = new Set([
  AUTO_LOGIN_KEY_NAME,
  'RoburTrainer (Auto-inloggning)',
]);

export function shouldNotifySessionExpired({ hasPersistentApiKey = false } = {}) {
  return !hasPersistentApiKey;
}

function timeoutSignal(ms = 30_000) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export function sanitizeSessionCookie(raw) {
  const str = String(raw || '').trim();
  if (!str || /[\r\n\x00-\x1f]/.test(str)) return '';

  const parts = str
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);

  const validPairs = [];
  let hasPrimarySession = false;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) return '';
    const name = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!ALLOWED_COOKIE_NAMES.has(name)) return '';
    if (!val || !COOKIE_VALUE_RE.test(val)) return '';
    if (PRIMARY_SESSION_NAMES.has(name)) hasPrimarySession = true;
    validPairs.push(`${name}=${val}`);
  }

  return hasPrimarySession ? validPairs.join('; ') : '';
}

function extractSessionCookie(headers) {
  if (!headers) return '';
  let setCookies = [];
  if (typeof headers.getSetCookie === 'function') {
    setCookies = headers.getSetCookie() || [];
  }
  if (setCookies.length === 0 && typeof headers.get === 'function') {
    const raw = headers.get('set-cookie');
    // Several cookies may be joined by commas; Expires dates also contain commas
    if (raw) setCookies = raw.split(/,(?=\s*[\w-]+=)/);
  }

  let sessionPair = '';
  let devicePair = '';

  for (const item of setCookies) {
    const pair = String(item).split(';')[0].trim();
    const eqIdx = pair.indexOf('=');
    const name = pair.slice(0, Math.max(0, eqIdx)).trim();
    const value = pair.slice(eqIdx + 1).trim();
    // Reject an unexpected value outright; a truncated one gives a broken session (#74)
    if (!ALLOWED_COOKIE_NAMES.has(name) || !COOKIE_VALUE_RE.test(value)) continue;
    if (name === 'healthchat_session') sessionPair = `${name}=${value}`;
    else if (name === 'session_token' && !sessionPair) sessionPair = `${name}=${value}`;
    else if (name === 'hc_device') devicePair = `${name}=${value}`;
  }

  if (!sessionPair) return '';
  const combined = devicePair ? `${sessionPair}; ${devicePair}` : sessionPair;
  return sanitizeSessionCookie(combined);
}

function estimateMaxHrFromBirthDate(birthDateIso) {
  if (!birthDateIso) return null;
  const year = Number(String(birthDateIso).slice(0, 4));
  if (!Number.isFinite(year) || year < 1910) return null;
  const age = Math.max(18, new Date().getFullYear() - year);
  return Math.round(208 - 0.7 * age);
}

export function normalizeUserPayload(data = {}, fallbackFtp = 200, fallbackProfile = {}) {
  const prof = data.profile || data || {};
  const ftpWatts =
    Number(
      prof.cycling_ftp ||
        prof.ftp ||
        prof.cycling_ftp_w ||
        data.cycling_ftp ||
        0
    ) ||
    Number(fallbackProfile.ftpWatts) ||
    fallbackFtp;
  const weightKg =
    Number(prof.weight_kg || data.weight_kg || 0) ||
    Number(fallbackProfile.weightKg) ||
    78;
  // Server value, then the athlete's own value; the age formula only replaces the default (#67)
  const remoteMaxHr = Number(prof.max_hr || data.max_hr || 0) || null;
  const localMaxHr = Number(fallbackProfile.maxHr) || null;
  const hasOwnMaxHr = localMaxHr != null && fallbackProfile.maxHrSource !== 'default';
  const maxHr =
    remoteMaxHr ||
    (hasOwnMaxHr ? localMaxHr : null) ||
    estimateMaxHrFromBirthDate(prof.birth_date) ||
    localMaxHr ||
    186;
  const maxHrSource = remoteMaxHr
    ? 'remote'
    : hasOwnMaxHr
      ? fallbackProfile.maxHrSource || 'user'
      : 'default';
  const restingHr =
    Number(prof.resting_hr || data.resting_hr || 0) ||
    Number(fallbackProfile.restingHr) ||
    55;

  return {
    userId: data.user_id || null,
    email: data.email || '',
    sessionIdleSeconds: Number(data.session_idle_seconds) || 300,
    athlete: {
      ftpWatts,
      weightKg,
      maxHr,
      maxHrSource,
      restingHr,
      primaryGoal:
        prof.training_goals || prof.primary_goal || fallbackProfile.primaryGoal || null,
    },
  };
}

export class RoburAuthService {
  constructor({
    origin = DEFAULT_ORIGIN,
    sessionCookie = '',
    fetchFn = globalThis.fetch,
  } = {}) {
    this.origin = String(origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
    this.sessionCookie = sanitizeSessionCookie(sessionCookie);
    this.fetchFn =
      fetchFn === globalThis.fetch && typeof globalThis.fetch === 'function'
        ? (...args) => globalThis.fetch(...args)
        : fetchFn;
  }

  _headers(extra = {}) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'sv',
      Origin: this.origin,
      Referer: `${this.origin}/`,
      ...extra,
    };
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (cleanCookie) {
      h.Cookie = cleanCookie;
    }
    return h;
  }

  async _fetch(url, opts = {}, timeoutMs = 30_000) {
    try {
      return await this.fetchFn(url, {
        ...opts,
        signal: timeoutSignal(timeoutMs),
      });
    } catch (err) {
      throw toNetworkError(err);
    }
  }

  _adoptSessionCookie(headers) {
    this.sessionCookie = extractSessionCookie(headers);
    if (!this.sessionCookie) {
      throw new Error('Inloggningen godkändes men ingen session togs emot. Försök igen.');
    }
  }

  async login({ email, password, fallbackFtp = 200, fallbackProfile = {} }) {
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !password) {
      throw new Error('Fyll i både e-postadress och lösenord.');
    }

    const res = await this._fetch(`${this.origin}/api/auth/login`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ email: cleanEmail, password }),
    });

    const data = await res.json().catch(() => ({}));

    if (res.ok && data.status === 'mfa_required') {
      return {
        status: 'mfa_required',
        mfaChallengeId: data.mfa_challenge_id,
        email: cleanEmail,
      };
    }

    if (!res.ok) {
      const detail = detailToText(data.detail);
      if (
        res.status === 403 &&
        (data.code === 'AUTH_EMAIL_NOT_VERIFIED' || detail === 'AUTH_EMAIL_NOT_VERIFIED')
      ) {
        throw new Error(
          'Ditt RoburformaAI-konto är inte e-postverifierat ännu. Klicka på länken i verifieringsmejlet först.'
        );
      }
      throw new Error(
        detail || 'Inloggningen misslyckades. Kontrollera e-postadress och lösenord.'
      );
    }

    this._adoptSessionCookie(res.headers);

    const normalized = normalizeUserPayload(data, fallbackFtp, fallbackProfile);
    return {
      status: 'authenticated',
      sessionCookie: this.sessionCookie,
      ...normalized,
    };
  }

  async verifyMfa({ mfaChallengeId, code, fallbackFtp = 200, fallbackProfile = {} }) {
    const cleanCode = String(code || '').trim();
    if (!mfaChallengeId || !cleanCode) {
      throw new Error('Ange verifieringskoden från din authenticator-app.');
    }

    const res = await this._fetch(`${this.origin}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        mfa_challenge_id: mfaChallengeId,
        code: cleanCode,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(detailToText(data.detail) || 'Fel tvåfaktorskod. Försök igen.');
    }

    this._adoptSessionCookie(res.headers);

    const normalized = normalizeUserPayload(data, fallbackFtp, fallbackProfile);
    return {
      status: 'authenticated',
      sessionCookie: this.sessionCookie,
      ...normalized,
    };
  }

  async checkSession(fallbackFtp = 200, fallbackProfile = {}) {
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (!cleanCookie) return null;
    const res = await this._fetch(`${this.origin}/api/auth/me`, {
      method: 'GET',
      headers: this._headers(),
    });
    if (res.status === 401 || res.status === 403) {
      this.sessionCookie = '';
      return null;
    }
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const detail = detailToText(errData?.detail);
      throw new Error(
        `Kunde inte nå RoburformaAI (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`
      );
    }
    const data = await res.json().catch(() => null);
    if (!data) return null;
    return normalizeUserPayload(data, fallbackFtp, fallbackProfile);
  }

  async pingSession() {
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (!cleanCookie) return 'expired';
    try {
      const res = await this._fetch(
        `${this.origin}/api/auth/ping`,
        {
          method: 'POST',
          headers: this._headers(),
        },
        15_000
      );
      if (sanitizeSessionCookie(this.sessionCookie) !== cleanCookie) return 'unknown';
      if (res.status === 401) {
        this.sessionCookie = '';
        return 'expired';
      }
      return res.ok ? 'ok' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async mintPersistentApiKey({
    currentPassword,
    mfaCode = null,
    keyName = AUTO_LOGIN_KEY_NAME,
    expiresInDays = 365,
  } = {}) {
    const cleanCookie = sanitizeSessionCookie(this.sessionCookie);
    if (!cleanCookie || !currentPassword) return null;

    try {
      const listRes = await this._fetch(
        `${this.origin}/api/v1/external/keys`,
        {
          method: 'GET',
          headers: this._headers(),
        },
        15_000
      );
      if (listRes.ok) {
        const listData = await listRes.json().catch(() => ({}));
        const existing = Array.isArray(listData?.keys) ? listData.keys : [];
        const namesToClean = new Set([keyName, ...LEGACY_AUTO_LOGIN_KEY_NAMES]);
        for (const k of existing) {
          if (k && namesToClean.has(k.name) && k.id) {
            await this._fetch(
              `${this.origin}/api/v1/external/keys/${encodeURIComponent(String(k.id))}`,
              {
                method: 'DELETE',
                headers: this._headers(),
              },
              10_000
            ).catch(() => {});
          }
        }
      }

      const body = {
        name: keyName,
        scopes: ['read', 'write'],
        expires_in_days: expiresInDays,
        current_password: currentPassword,
        ...(mfaCode ? { mfa_code: String(mfaCode).trim() } : {}),
      };

      const createRes = await this._fetch(
        `${this.origin}/api/v1/external/keys`,
        {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify(body),
        },
        20_000
      );
      if (!createRes.ok) return null;
      const created = await createRes.json().catch(() => null);
      if (!created?.api_key) return null;
      return {
        apiKey: String(created.api_key),
        keyId: created.id ?? null,
      };
    } catch {
      return null;
    }
  }

  async logout() {
    if (sanitizeSessionCookie(this.sessionCookie)) {
      await this._fetch(
        `${this.origin}/api/auth/logout`,
        {
          method: 'POST',
          headers: this._headers(),
        },
        15_000
      ).catch(() => {});
    }
    this.sessionCookie = '';
  }
}
