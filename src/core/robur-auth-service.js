/**
 * Direct authentication service for https://app.roburformaai.app
 * using email + password (+ TOTP/backup-code 2FA when enabled) — zero manual API keys.
 */

const DEFAULT_ORIGIN = 'https://app.roburformaai.app';

function extractSessionCookie(headers) {
  if (!headers) return '';
  let setCookies = [];
  if (typeof headers.getSetCookie === 'function') {
    setCookies = headers.getSetCookie() || [];
  }
  if (setCookies.length === 0 && typeof headers.get === 'function') {
    const raw = headers.get('set-cookie');
    if (raw) setCookies = [raw];
  }
  for (const item of setCookies) {
    const match = /\bsession_token=([^;\s,]+)/i.exec(item);
    if (match) return `session_token=${match[1]}`;
  }
  return '';
}

function estimateMaxHrFromBirthDate(birthDateIso) {
  if (!birthDateIso) return null;
  const year = Number(String(birthDateIso).slice(0, 4));
  if (!Number.isFinite(year) || year < 1910) return null;
  const age = Math.max(18, new Date().getFullYear() - year);
  return Math.round(208 - 0.7 * age);
}

function normalizeUserPayload(data = {}, fallbackFtp = 200) {
  const prof = data.profile || data || {};
  const ftpWatts =
    Number(
      prof.cycling_ftp ||
        prof.ftp ||
        prof.cycling_ftp_w ||
        data.cycling_ftp ||
        0
    ) || fallbackFtp;
  const weightKg = Number(prof.weight_kg || data.weight_kg || 0) || 78;
  const maxHr =
    Number(prof.max_hr || data.max_hr || 0) ||
    estimateMaxHrFromBirthDate(prof.birth_date) ||
    186;
  const restingHr = Number(prof.resting_hr || data.resting_hr || 0) || 55;

  return {
    userId: data.user_id || null,
    email: data.email || '',
    sessionIdleSeconds: Number(data.session_idle_seconds) || 300,
    athlete: {
      ftpWatts,
      weightKg,
      maxHr,
      restingHr,
      primaryGoal: prof.training_goals || prof.primary_goal || null,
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
    this.sessionCookie = sessionCookie || '';
    this.fetchFn = fetchFn;
  }

  _headers(extra = {}) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'sv',
      ...extra,
    };
    if (this.sessionCookie) {
      h.Cookie = this.sessionCookie;
    }
    return h;
  }

  async login({ email, password, fallbackFtp = 200 }) {
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !password) {
      throw new Error('Fyll i både e-postadress och lösenord.');
    }

    const res = await this.fetchFn(`${this.origin}/api/auth/login`, {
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
      if (
        res.status === 403 &&
        (data.code === 'AUTH_EMAIL_NOT_VERIFIED' ||
          data.detail === 'AUTH_EMAIL_NOT_VERIFIED')
      ) {
        throw new Error(
          'Ditt RoburformaAI-konto är inte e-postverifierat ännu. Klicka på länken i verifieringsmejlet först.'
        );
      }
      throw new Error(
        data.detail || 'Inloggningen misslyckades. Kontrollera e-postadress och lösenord.'
      );
    }

    const cookie = extractSessionCookie(res.headers);
    if (cookie) this.sessionCookie = cookie;

    const normalized = normalizeUserPayload(data, fallbackFtp);
    return {
      status: 'authenticated',
      sessionCookie: this.sessionCookie,
      ...normalized,
    };
  }

  async verifyMfa({ mfaChallengeId, code, fallbackFtp = 200 }) {
    const cleanCode = String(code || '').trim();
    if (!mfaChallengeId || !cleanCode) {
      throw new Error('Ange verifieringskoden från din authenticator-app.');
    }

    const res = await this.fetchFn(`${this.origin}/api/auth/mfa/verify`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        mfa_challenge_id: mfaChallengeId,
        code: cleanCode,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Fel tvåfaktorskod. Försök igen.');
    }

    const cookie = extractSessionCookie(res.headers);
    if (cookie) this.sessionCookie = cookie;

    const normalized = normalizeUserPayload(data, fallbackFtp);
    return {
      status: 'authenticated',
      sessionCookie: this.sessionCookie,
      ...normalized,
    };
  }

  async checkSession(fallbackFtp = 200) {
    if (!this.sessionCookie) return null;
    const res = await this.fetchFn(`${this.origin}/api/auth/me`, {
      method: 'GET',
      headers: this._headers(),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data) return null;
    return normalizeUserPayload(data, fallbackFtp);
  }

  async pingSession() {
    if (!this.sessionCookie) return false;
    try {
      const res = await this.fetchFn(`${this.origin}/api/auth/ping`, {
        method: 'POST',
        headers: this._headers(),
      });
      if (res.status === 401) {
        this.sessionCookie = '';
        return false;
      }
      return res.ok;
    } catch {
      return false;
    }
  }

  async logout() {
    if (this.sessionCookie) {
      await this.fetchFn(`${this.origin}/api/auth/logout`, {
        method: 'POST',
        headers: this._headers(),
      }).catch(() => {});
    }
    this.sessionCookie = '';
  }
}
