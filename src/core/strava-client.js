/**
 * Official Strava OAuth2 (with RFC 7636 PKCE S256) & v3 Uploads API client
 * for uploading 1 Hz .TCX indoor trainer rides.
 */

import crypto from 'node:crypto';

const STRAVA_OAUTH_AUTHORIZE = 'https://www.strava.com/oauth/authorize';
const STRAVA_OAUTH_TOKEN = 'https://www.strava.com/oauth/token';
const STRAVA_OAUTH_DEAUTHORIZE = 'https://www.strava.com/oauth/deauthorize';
const STRAVA_UPLOADS_URL = 'https://www.strava.com/api/v3/uploads';

function timeoutSignal(ms = 30_000) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

function parseDuplicateActivityId(errorMsg) {
  const m = /duplicate of (?:activity\s*)?(\d+)/i.exec(String(errorMsg || ''));
  return m ? Number(m[1]) : null;
}

function isDuplicateError(errorMsg) {
  return /duplicate of/i.test(String(errorMsg || ''));
}

export class StravaClient {
  constructor({
    clientId,
    clientSecret,
    accessToken = '',
    refreshToken = '',
    expiresAt = 0,
    fetchFn = globalThis.fetch,
    pollIntervalMs = 1500,
    maxPollAttempts = 25,
    onTokensRefreshed = null,
  } = {}) {
    this.clientId = String(clientId || '').trim();
    this.clientSecret = String(clientSecret || '').trim();
    this.accessToken = String(accessToken || '').trim();
    this.refreshToken = String(refreshToken || '').trim();
    this.expiresAt = Number(expiresAt) || 0;
    this.fetchFn = fetchFn;
    this.pollIntervalMs = pollIntervalMs;
    this.maxPollAttempts = maxPollAttempts;
    this.onTokensRefreshed = onTokensRefreshed;
  }

  static generatePkcePair() {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    return {
      codeVerifier,
      codeChallenge,
      codeChallengeMethod: 'S256',
    };
  }

  static validateRedirectUri(redirectUri) {
    let parsed;
    try {
      parsed = new URL(String(redirectUri || ''));
    } catch {
      throw new Error('Ogiltig redirectUri för OAuth.');
    }
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]');
    if (!isHttps && !isLoopbackHttp) {
      throw new Error('Osäker redirectUri: måste använda https eller lokal loopback (127.0.0.1).');
    }
    return parsed.toString();
  }

  static validateGrantedScopes(scopeInput) {
    const scopes = Array.isArray(scopeInput)
      ? scopeInput.map((s) => String(s).trim())
      : String(scopeInput || '')
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
    if (!scopes.includes('activity:write') && !scopes.includes('activity:write_all')) {
      throw new Error(
        'Strava-behörigheten activity:write saknas — bocka i uppladdning av aktiviteter vid inloggning.'
      );
    }
    return scopes;
  }

  static async deauthorize({ accessToken, fetchFn = globalThis.fetch } = {}) {
    const clean = String(accessToken || '').trim();
    if (!clean) return false;
    const res = await fetchFn(STRAVA_OAUTH_DEAUTHORIZE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clean}`,
        Accept: 'application/json',
      },
      signal: timeoutSignal(15_000),
    }).catch(() => null);
    return Boolean(res?.ok);
  }

  static buildAuthorizeUrl({ clientId, redirectUri, state = '', codeChallenge = '' }) {
    const safeRedirect = StravaClient.validateRedirectUri(redirectUri);
    const challenge =
      String(codeChallenge || '').trim() || StravaClient.generatePkcePair().codeChallenge;
    const params = new URLSearchParams({
      client_id: String(clientId || '').trim(),
      response_type: 'code',
      redirect_uri: safeRedirect,
      approval_prompt: 'auto',
      scope: 'activity:write,read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    if (state) params.set('state', state);
    return `${STRAVA_OAUTH_AUTHORIZE}?${params.toString()}`;
  }

  static async exchangeCode({
    clientId,
    clientSecret,
    code,
    codeVerifier = '',
    grantedScope = null,
    fetchFn = globalThis.fetch,
  }) {
    if (grantedScope != null) {
      StravaClient.validateGrantedScopes(grantedScope);
    }

    const payload = {
      client_id: String(clientId || '').trim(),
      client_secret: String(clientSecret || '').trim(),
      code: String(code || '').trim(),
      grant_type: 'authorization_code',
    };
    if (codeVerifier) {
      payload.code_verifier = String(codeVerifier).trim();
    }

    const res = await fetchFn(STRAVA_OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: timeoutSignal(30_000),
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Strava OAuth-utbyte misslyckades (HTTP ${res.status}): ${errTxt}`);
    }

    const data = await res.json();
    const athlete = data.athlete || {};
    const athleteName =
      [athlete.firstname, athlete.lastname].filter(Boolean).join(' ').trim() ||
      athlete.username ||
      'Strava-atlet';

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Number(data.expires_at) || 0,
      athleteId: athlete.id || null,
      athleteName,
    };
  }

  async ensureValidAccessToken() {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.accessToken && this.expiresAt > nowSec + 60) {
      return this.accessToken;
    }

    if (!this.refreshToken || !this.clientId || !this.clientSecret) {
      throw new Error(
        'Strava är inte auktoriserat eller saknar refresh-token. Koppla ditt Strava-konto under Integrationer & Profil.'
      );
    }

    const res = await this.fetchFn(STRAVA_OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
      }),
      signal: timeoutSignal(30_000),
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Kunde inte förnya Strava-token (HTTP ${res.status}): ${errTxt}`);
    }

    const data = await res.json();
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token || this.refreshToken;
    this.expiresAt = Number(data.expires_at) || nowSec + 3600;

    if (typeof this.onTokensRefreshed === 'function') {
      await this.onTokensRefreshed({
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        expiresAt: this.expiresAt,
      });
    }

    return this.accessToken;
  }

  async uploadTcxActivity({
    tcxXml,
    name = 'RoburIndoorCycling Pass',
    description = '',
    externalId = `robur-${Date.now()}.tcx`,
  }) {
    const token = await this.ensureValidAccessToken();

    const form = new FormData();
    const blob = new Blob([tcxXml], { type: 'application/xml' });
    form.append('file', blob, externalId.endsWith('.tcx') ? externalId : `${externalId}.tcx`);
    form.append('data_type', 'tcx');
    form.append('name', name);
    if (description) form.append('description', description);
    form.append('trainer', '1');
    form.append('sport_type', 'VirtualRide');
    form.append('external_id', externalId);

    const res = await this.fetchFn(STRAVA_UPLOADS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
      signal: timeoutSignal(120_000),
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Strava-uppladdning nekades (HTTP ${res.status}): ${errTxt}`);
    }

    let uploadState = await res.json();
    if (uploadState.error) {
      if (isDuplicateError(uploadState.error)) {
        const dupId = parseDuplicateActivityId(uploadState.error);
        return {
          uploadId: uploadState.id,
          activityId: dupId,
          duplicate: true,
          pending: false,
          status: 'Passet fanns redan på Strava',
          activityUrl: dupId
            ? `https://www.strava.com/activities/${dupId}`
            : 'https://www.strava.com/athlete/training',
        };
      }
      throw new Error(`Strava rapporterade fel vid uppladdning: ${uploadState.error}`);
    }

    let attempts = 0;
    let transientFailures = 0;
    while (!uploadState.activity_id && attempts < this.maxPollAttempts) {
      attempts += 1;
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));

      let pollRes;
      try {
        pollRes = await this.fetchFn(`${STRAVA_UPLOADS_URL}/${uploadState.id}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: timeoutSignal(30_000),
        });
      } catch (netErr) {
        transientFailures += 1;
        if (transientFailures <= 3 && attempts < this.maxPollAttempts) {
          continue;
        }
        throw netErr;
      }

      if (!pollRes.ok) {
        if (
          (pollRes.status >= 500 || pollRes.status === 429) &&
          transientFailures < 3 &&
          attempts < this.maxPollAttempts
        ) {
          transientFailures += 1;
          continue;
        }
        const errTxt = await pollRes.text().catch(() => '');
        throw new Error(`Kunde inte kontrollera Strava-status (HTTP ${pollRes.status}): ${errTxt}`);
      }

      transientFailures = 0;
      uploadState = await pollRes.json();
      if (uploadState.error) {
        if (isDuplicateError(uploadState.error)) {
          const dupId = parseDuplicateActivityId(uploadState.error);
          return {
            uploadId: uploadState.id,
            activityId: dupId,
            duplicate: true,
            pending: false,
            status: 'Passet fanns redan på Strava',
            activityUrl: dupId
              ? `https://www.strava.com/activities/${dupId}`
              : 'https://www.strava.com/athlete/training',
          };
        }
        throw new Error(`Strava kunde inte bearbeta TCX-filen: ${uploadState.error}`);
      }
    }

    const activityId = uploadState.activity_id || null;
    const pending = !activityId;

    return {
      uploadId: uploadState.id,
      activityId,
      pending,
      status: pending
        ? 'Strava bearbetar fortfarande passet i bakgrunden'
        : uploadState.status || 'Uppladdad till Strava',
      activityUrl: activityId
        ? `https://www.strava.com/activities/${activityId}`
        : 'https://www.strava.com/athlete/training',
    };
  }
}
