/**
 * Official Strava OAuth2 & v3 Uploads API client for uploading 1 Hz .TCX
 * indoor trainer rides (Watts + Heart Rate + Cadence + Virtual Distance).
 */

const STRAVA_OAUTH_AUTHORIZE = 'https://www.strava.com/oauth/authorize';
const STRAVA_OAUTH_TOKEN = 'https://www.strava.com/oauth/token';
const STRAVA_UPLOADS_URL = 'https://www.strava.com/api/v3/uploads';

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

  static buildAuthorizeUrl({ clientId, redirectUri, state = '' }) {
    const params = new URLSearchParams({
      client_id: String(clientId || '').trim(),
      response_type: 'code',
      redirect_uri: redirectUri,
      approval_prompt: 'auto',
      scope: 'activity:write,read',
    });
    if (state) params.set('state', state);
    return `${STRAVA_OAUTH_AUTHORIZE}?${params.toString()}`;
  }

  static async exchangeCode({
    clientId,
    clientSecret,
    code,
    fetchFn = globalThis.fetch,
  }) {
    const res = await fetchFn(STRAVA_OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: String(clientId || '').trim(),
        client_secret: String(clientSecret || '').trim(),
        code: String(code || '').trim(),
        grant_type: 'authorization_code',
      }),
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
    name = 'RoburTrainer Pass',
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
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Strava-uppladdning nekades (HTTP ${res.status}): ${errTxt}`);
    }

    let uploadState = await res.json();
    if (uploadState.error) {
      throw new Error(`Strava rapporterade fel vid uppladdning: ${uploadState.error}`);
    }

    let attempts = 0;
    while (!uploadState.activity_id && attempts < this.maxPollAttempts) {
      attempts += 1;
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));

      const pollRes = await this.fetchFn(`${STRAVA_UPLOADS_URL}/${uploadState.id}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });

      if (!pollRes.ok) {
        const errTxt = await pollRes.text().catch(() => '');
        throw new Error(`Kunde inte kontrollera Strava-status (HTTP ${pollRes.status}): ${errTxt}`);
      }

      uploadState = await pollRes.json();
      if (uploadState.error) {
        throw new Error(`Strava kunde inte bearbeta TCX-filen: ${uploadState.error}`);
      }
    }

    return {
      uploadId: uploadState.id,
      activityId: uploadState.activity_id || null,
      status: uploadState.status || 'Uppladdad till Strava',
      activityUrl: uploadState.activity_id
        ? `https://www.strava.com/activities/${uploadState.activity_id}`
        : 'https://www.strava.com/athlete/training',
    };
  }
}
