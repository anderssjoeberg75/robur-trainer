import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { RoburAuthService } from '../src/core/robur-auth-service.js';
import { AppStorage } from '../src/main/storage.js';

function mockAuthRes(body, { status = 200, setCookie = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      getSetCookie: setCookie ? () => [setCookie] : () => [],
      get: (name) =>
        name.toLowerCase() === 'set-cookie' && setCookie ? setCookie : null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('RoburAuthService (Direct Email + Password + MFA Login to app.roburformaai.app)', () => {
  it('logs in directly with email and password, extracts session_token cookie, and normalizes athlete profile', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      mockAuthRes(
        {
          user_id: 7,
          email: 'anders@example.se',
          session_idle_seconds: 300,
          profile: {
            cycling_ftp: 230,
            weight_kg: 77,
            max_hr: 185,
            resting_hr: 51,
          },
        },
        { setCookie: 'session_token=sess_abc123; HttpOnly; Path=/; SameSite=Lax' }
      )
    );

    const auth = new RoburAuthService({ fetchFn: mockFetch });
    const result = await auth.login({
      email: 'anders@example.se',
      password: 'StrongPassword123',
    });

    expect(result.status).toBe('authenticated');
    expect(result.email).toBe('anders@example.se');
    expect(result.sessionCookie).toBe('session_token=sess_abc123');
    expect(result.athlete.ftpWatts).toBe(230);
    expect(result.athlete.weightKg).toBe(77);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://app.roburformaai.app/api/auth/login');
    expect(JSON.parse(opts.body)).toEqual({
      email: 'anders@example.se',
      password: 'StrongPassword123',
    });
  });

  it('handles 2-step MFA login (mfa_required -> /api/auth/mfa/verify) seamlessly', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        mockAuthRes({
          status: 'mfa_required',
          mfa_challenge_id: 'chal_999',
        })
      )
      .mockResolvedValueOnce(
        mockAuthRes(
          {
            user_id: 7,
            email: 'anders@example.se',
            profile: { cycling_ftp: 245, weight_kg: 76 },
          },
          { setCookie: 'session_token=sess_mfa_ok; HttpOnly; Path=/' }
        )
      );

    const auth = new RoburAuthService({ fetchFn: mockFetch });
    const step1 = await auth.login({
      email: 'anders@example.se',
      password: 'StrongPassword123',
    });

    expect(step1.status).toBe('mfa_required');
    expect(step1.mfaChallengeId).toBe('chal_999');

    const step2 = await auth.verifyMfa({
      mfaChallengeId: step1.mfaChallengeId,
      code: '654321',
    });

    expect(step2.status).toBe('authenticated');
    expect(step2.sessionCookie).toBe('session_token=sess_mfa_ok');
    expect(step2.athlete.ftpWatts).toBe(245);
  });

  it('returns clear Swedish error messages on wrong credentials or unverified email', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        mockAuthRes({ detail: 'Fel e-postadress eller lösenord.' }, { status: 401 })
      )
      .mockResolvedValueOnce(
        mockAuthRes({ code: 'AUTH_EMAIL_NOT_VERIFIED' }, { status: 403 })
      );

    const auth = new RoburAuthService({ fetchFn: mockFetch });

    await expect(
      auth.login({ email: 'a@b.se', password: 'wrong' })
    ).rejects.toThrow(/lösenord/i);

    await expect(
      auth.login({ email: 'a@b.se', password: 'unverified' })
    ).rejects.toThrow(/verifiera/i);
  });

  it('pings /api/auth/ping with Cookie header to prevent idle logout, distinguishes transient errors from 401, and logs out cleanly', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(mockAuthRes({ ok: true }, { status: 200 }))
      .mockResolvedValueOnce(mockAuthRes({ error: 'Unavailable' }, { status: 503 }))
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce(mockAuthRes({ ok: true }, { status: 200 }));

    const auth = new RoburAuthService({
      fetchFn: mockFetch,
      sessionCookie: 'session_token=sess_live',
    });

    expect(await auth.pingSession()).toBe('ok');
    expect(mockFetch.mock.calls[0][0]).toBe('https://app.roburformaai.app/api/auth/ping');
    expect(mockFetch.mock.calls[0][1].headers.Cookie).toBe('session_token=sess_live');

    // Transient 503 and network glitch must return 'unknown' and preserve cookie (#39)
    expect(await auth.pingSession()).toBe('unknown');
    expect(await auth.pingSession()).toBe('unknown');
    expect(auth.sessionCookie).toBe('session_token=sess_live');

    await auth.logout();
    expect(auth.sessionCookie).toBe('');
  });

  it('persists encrypted RoburformaAI login session and autoUpload preference in AppStorage', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-login-store-'));
    const store = new AppStorage({
      baseDir: tmpDir,
      cipher: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(`dpapi:${s}`, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^dpapi:/, ''),
      },
    });

    store.saveRoburSession({
      email: 'anders@example.se',
      sessionCookie: 'session_token=secret_cookie_val',
      autoUpload: true,
    });

    const loaded = store.loadRoburSession();
    expect(loaded.email).toBe('anders@example.se');
    expect(loaded.sessionCookie).toBe('session_token=secret_cookie_val');
    expect(loaded.autoUpload).toBe(true);

    const raw = fs.readFileSync(path.join(tmpDir, 'robur-session.json'), 'utf8');
    expect(raw).not.toContain('secret_cookie_val');

    store.clearRoburSession();
    expect(store.loadRoburSession().email).toBe('');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
