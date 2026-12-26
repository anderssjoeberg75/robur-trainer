import { describe, it, expect, vi } from 'vitest';
import {
  RoburAuthService,
  sanitizeSessionCookie,
} from '../src/core/robur-auth-service.js';
import { RoburFormaClient } from '../src/core/robur-api-client.js';
import { formatRoburActivityPayload } from '../src/core/workout-analytics.js';

function mockRes(body, { status = 200, setCookies = [] } = {}) {
  const isText = typeof body === 'string';
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      getSetCookie: () => setCookies,
      get: (name) =>
        name.toLowerCase() === 'set-cookie' ? setCookies.join(', ') : null,
    },
    json: async () => (isText ? JSON.parse(body) : body),
    text: async () => (isText ? body : JSON.stringify(body)),
  };
}

describe('RoburformaAI Live CSRF Origin/Referer, healthchat_session Cookie & Session Sync', () => {
  it('sends Origin and Referer headers on login/MFA/ping and extracts healthchat_session + hc_device cookies', async () => {
    const fetchFn = vi.fn(async (_url, opts) => {
      // Simulate real app.roburformaai.app CSRF middleware!
      if (
        opts?.method === 'POST' &&
        (opts?.headers?.Origin !== 'https://app.roburformaai.app' ||
          opts?.headers?.Referer !== 'https://app.roburformaai.app/')
      ) {
        return mockRes(
          { detail: 'CSRF validation failed: missing Origin/Referer' },
          { status: 403 }
        );
      }
      return mockRes(
        {
          status: 'success',
          user_id: 1,
          email: 'anders@andrix.se',
          profile: { cycling_ftp: 255, weight_kg: 76 },
        },
        {
          setCookies: [
            'healthchat_session=hc_sess_987654321; HttpOnly; Secure; Path=/; SameSite=lax',
            'hc_device=dev_bind_abc123; HttpOnly; Secure; Path=/; SameSite=lax',
            'lang=sv; Path=/',
          ],
        }
      );
    });

    const auth = new RoburAuthService({ fetchFn });
    const res = await auth.login({
      email: 'anders@andrix.se',
      password: 'ValidPassword123',
    });

    expect(res.status).toBe('authenticated');
    expect(res.sessionCookie).toContain('healthchat_session=hc_sess_987654321');
    expect(res.sessionCookie).toContain('hc_device=dev_bind_abc123');
    expect(res.athlete.ftpWatts).toBe(255);

    expect(
      sanitizeSessionCookie('healthchat_session=hc_sess_987654321; hc_device=dev_bind_abc123')
    ).toBe('healthchat_session=hc_sess_987654321; hc_device=dev_bind_abc123');

    // pingSession must also include Origin + Referer + Cookie
    expect(await auth.pingSession()).toBe('ok');
    const pingHeaders = fetchFn.mock.calls[1][1].headers;
    expect(pingHeaders.Origin).toBe('https://app.roburformaai.app');
    expect(pingHeaders.Referer).toBe('https://app.roburformaai.app/');
    expect(pingHeaders.Cookie).toContain('healthchat_session=hc_sess_987654321');
  });

  it('syncs planned cycling workouts (including native .zwo export) and profile via healthchat_session cookie without needing an API key', async () => {
    const sampleZwo = `<workout_file>
      <name>Tröskel 3x10</name>
      <description>3x10 min @ 98% FTP</description>
      <workout>
        <Warmup Duration="600" PowerLow="0.50" PowerHigh="0.75" />
        <IntervalsT Repeat="3" OnDuration="600" OffDuration="240" OnPower="0.98" OffPower="0.55" />
        <Cooldown Duration="300" PowerLow="0.65" PowerHigh="0.45" />
      </workout>
    </workout_file>`;

    const fetchFn = vi.fn(async (url, opts) => {
      expect(opts.headers.Cookie).toBe('healthchat_session=hc_live_cookie');
      expect(opts.headers.Origin).toBe('https://app.roburformaai.app');

      if (url === 'https://app.roburformaai.app/api/auth/me') {
        return mockRes({
          user_id: 1,
          email: 'anders@andrix.se',
          profile: { cycling_ftp: 260, weight_kg: 75, max_hr: 188, resting_hr: 49 },
        });
      }
      if (url === 'https://app.roburformaai.app/api/analytics/thresholds') {
        return mockRes({ cycling: { ftp: 262 } });
      }
      if (url.startsWith('https://app.roburformaai.app/api/dashboard/summary')) {
        return mockRes({
          latest: { hrv: 71, resting_hr: 48, body_battery: 86, sleep_hours: 7.9 },
        });
      }
      if (url.startsWith('https://app.roburformaai.app/api/training/sessions')) {
        const todayIso = new Date().toLocaleDateString('sv-SE');
        return mockRes([
          {
            uuid: 'sess-uuid-1',
            date: todayIso,
            sport: 'cycling',
            status: 'planned',
            title: 'Tröskel 3x10',
            duration_minutes: 55,
            why: 'Bygger tröskelkapacitet.',
          },
          {
            uuid: 'sess-run-2',
            date: todayIso,
            sport: 'running',
            status: 'planned',
            title: 'Distanslöpning',
            duration_minutes: 45,
          },
        ]);
      }
      if (url === 'https://app.roburformaai.app/api/cycling/session/sess-uuid-1/zwo') {
        return mockRes(sampleZwo);
      }
      return mockRes({ detail: 'Not Found' }, { status: 404 });
    });

    const client = new RoburFormaClient({
      sessionCookie: 'healthchat_session=hc_live_cookie',
      fetchFn,
    });

    const bundle = await client.syncAthleteAndWorkouts({ days: 14 });
    expect(bundle.athlete.ftpWatts).toBe(260);
    expect(bundle.athlete.weightKg).toBe(75);
    expect(bundle.readiness.hrv).toBe(71);
    expect(bundle.plannedWorkouts.length).toBe(1);
    expect(bundle.plannedWorkouts[0].title).toBe('Tröskel 3x10');
    expect(bundle.plannedWorkouts[0].why).toBe('Bygger tröskelkapacitet.');
    expect(bundle.plannedWorkouts[0].scheduledDate).toBe(
      new Date().toLocaleDateString('sv-SE')
    );
    // 1 warmup + 6 intervals + 1 cooldown = 8 exact blocks from native .zwo!
    expect(bundle.plannedWorkouts[0].blocks.length).toBe(8);
  });

  it('formats ManualActivityRequest with required activity_name & distance_km and uploads via POST /api/activities/manual when cookie-authenticated', async () => {
    const summary = {
      durationSec: 2700,
      durationMinutes: 45,
      distanceMeters: 24500,
      avgPowerWatts: 210,
      maxPowerWatts: 310,
      normalizedPowerWatts: 222,
      intensityFactor: 0.89,
      tss: 59,
      workKj: 567,
      caloriesKcal: 578,
      avgHrBpm: 154,
      maxHrBpm: 173,
      avgCadenceRpm: 90,
      aerobicDecouplingPct: 2.4,
      wattsPerBpm: 1.36,
      hrZoneSeconds: [60, 600, 1400, 640, 0],
      blockSplits: [],
    };

    const formatted = formatRoburActivityPayload({
      summary,
      workoutTitle: 'Sweet Start 3x15',
      rpe: 7,
      date: '2026-12-25',
      clientActivityId: 'ride-1766650000',
    });

    expect(formatted.strict.activity_name).toBe('Sweet Start 3x15');
    expect(formatted.strict.distance_km).toBeCloseTo(24.5, 2);
    expect(formatted.strict.client_activity_id).toBe('ride-1766650000');

    const fetchFn = vi.fn(async (url, opts) => {
      expect(url).toBe('https://app.roburformaai.app/api/activities/manual');
      expect(opts.headers.Origin).toBe('https://app.roburformaai.app');
      expect(opts.headers.Referer).toBe('https://app.roburformaai.app/');
      expect(opts.headers.Cookie).toBe('healthchat_session=hc_live_cookie');
      const body = JSON.parse(opts.body);
      expect(body.activity_name).toBe('Sweet Start 3x15');
      expect(body.distance_km).toBeCloseTo(24.5, 2);
      return mockRes({ status: 'ok', activity_id: 'manual-123' }, { status: 200 });
    });

    const client = new RoburFormaClient({
      sessionCookie: 'healthchat_session=hc_live_cookie',
      fetchFn,
    });
    const res = await client.uploadCompletedWorkout({
      summary,
      workoutTitle: 'Sweet Start 3x15',
      rpe: 7,
      date: '2026-12-25',
      clientActivityId: 'ride-1766650000',
    });
    expect(res.activity_id).toBe('manual-123');
  });
});
