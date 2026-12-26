import { describe, it, expect, vi } from 'vitest';
import {
  RoburAuthService,
  shouldNotifySessionExpired,
} from '../src/core/robur-auth-service.js';
import {
  createWebDesktopBridge,
  createMemoryKeyValueStore,
} from '../src/renderer/web-desktop-bridge.js';

describe('Persistent 365-Day Saved Login ("Håll mig inloggad") across Desktop & PWA', () => {
  it('mints a 365-day hck_ external API key after email/password login and cleans up previous auto-login keys', async () => {
    const calls = [];
    const fetchFn = vi.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
      if (String(url).endsWith('/api/v1/external/keys') && (!opts.method || opts.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            keys: [
              { id: 40, name: 'RoburIndoorCycling (Auto-inloggning)' },
              { id: 41, name: 'RoburTrainer (Auto-inloggning)' },
              { id: 42, name: 'Min egen nyckel' },
            ],
          }),
        };
      }
      if (
        (String(url).endsWith('/api/v1/external/keys/40') ||
          String(url).endsWith('/api/v1/external/keys/41')) &&
        opts.method === 'DELETE'
      ) {
        return { ok: true, status: 200, json: async () => ({ status: 'success' }) };
      }
      if (String(url).endsWith('/api/v1/external/keys') && opts.method === 'POST') {
        const parsed = JSON.parse(opts.body);
        expect(parsed.name).toBe('RoburIndoorCycling (Auto-inloggning)');
        expect(parsed.expires_in_days).toBe(365);
        expect(parsed.scopes).toEqual(['read', 'write']);
        expect(parsed.current_password).toBe('CorrectHorseBatteryStaple!');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            id: 99,
            api_key: 'hck_persistent_365_day_token_abcdef123456',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const auth = new RoburAuthService({
      origin: 'https://app.roburformaai.app',
      sessionCookie: 'healthchat_session=valid_session_abc',
      fetchFn,
    });

    const minted = await auth.mintPersistentApiKey({
      currentPassword: 'CorrectHorseBatteryStaple!',
    });

    expect(minted).toEqual({
      apiKey: 'hck_persistent_365_day_token_abcdef123456',
      keyId: 99,
    });
    expect(calls.some((c) => c.url.endsWith('/keys/40') && c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/keys/41') && c.method === 'DELETE')).toBe(true);
    // Must not delete user's unrelated key 42
    expect(calls.some((c) => c.url.endsWith('/keys/42') && c.method === 'DELETE')).toBe(false);
  });

  it('does NOT log the user out when the 5-minute cookie expires if a persistent 365-day apiKey is saved', () => {
    expect(shouldNotifySessionExpired({ hasPersistentApiKey: true })).toBe(false);
    expect(shouldNotifySessionExpired({ hasPersistentApiKey: false })).toBe(true);
  });

  it('persists login across app restarts in Web/PWA mode via token exchange and remembers email address', async () => {
    const sharedDiskStore = createMemoryKeyValueStore();

    const mockFetch = vi.fn(async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/api/v1/external/token') && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        expect(body.email).toBe('anders@andrix.se');
        expect(body.password).toBe('mittLosenord123');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'authenticated',
            email: 'anders@andrix.se',
            api_key: 'hck_pwa_saved_token_12345678901234567890',
          }),
        };
      }
      if (u.endsWith('/api/v1/external/profile')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ftp: 255, weight_kg: 76, max_hr: 185, resting_hr: 50 }),
        };
      }
      if (u.includes('/api/v1/external/training-plan')) {
        return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
      }
      if (u.includes('/api/v1/external/summary')) {
        return { ok: true, status: 200, json: async () => ({ days: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    // Session 1: User logs in once with keepSignedIn = true (default)
    const bridgeSession1 = createWebDesktopBridge({
      kvStore: sharedDiskStore,
      fetchFn: mockFetch,
    });
    const loginRes = await bridgeSession1.loginRobur({
      email: 'anders@andrix.se',
      password: 'mittLosenord123',
      keepSignedIn: true,
    });
    expect(loginRes.status).toBe('authenticated');
    expect(loginRes.loggedIn).toBe(true);
    expect(loginRes.email).toBe('anders@andrix.se');

    // Session 2: User closes browser/computer and reopens PWA next day -> ALREADY logged in!
    const bridgeSession2 = createWebDesktopBridge({
      kvStore: sharedDiskStore,
      fetchFn: mockFetch,
    });
    const loadedNextDay = await bridgeSession2.loadSettings();
    expect(loadedNextDay.loggedIn).toBe(true);
    expect(loadedNextDay.email).toBe('anders@andrix.se');
    expect(loadedNextDay.rememberedEmail).toBe('anders@andrix.se');
    expect(loadedNextDay.ftpWatts).toBe(255);

    // Explicit logout clears loggedIn while keeping rememberedEmail convenient
    await bridgeSession2.logoutRobur();
    const afterLogout = await bridgeSession2.loadSettings();
    expect(afterLogout.loggedIn).toBe(false);
    expect(afterLogout.rememberedEmail).toBe('anders@andrix.se');
  });

  it('explains CORS restriction clearly when browser fetch from github.io is blocked by app.roburformaai.app', async () => {
    const corsBlockedFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    const bridge = createWebDesktopBridge({
      kvStore: createMemoryKeyValueStore(),
      fetchFn: corsBlockedFetch,
    });

    await expect(
      bridge.loginRobur({
        email: 'anders@andrix.se',
        password: 'mittRegularPassword',
      })
    ).rejects.toThrow(/CORS|API-nyckel|hck_|Store/i);
  });

  it('invokes browser window.fetch without Illegal invocation (never binds this to RoburFormaClient)', async () => {
    // Simulate real Chrome/Edge window.fetch which throws TypeError: Illegal invocation if `this` is a RoburFormaClient
    function strictBrowserFetch(url, opts = {}) {
      if (this && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      const u = String(url);
      if (u.endsWith('/api/v1/external/token') && opts.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            status: 'authenticated',
            email: 'anders@andrix.se',
            api_key: 'hck_browser_bind_ok_1234567890',
          }),
        });
      }
      if (u.endsWith('/api/v1/external/profile')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ cycling_ftp: 260, weight_kg: 76, max_hr: 185, resting_hr: 50 }),
        });
      }
      if (u.includes('/api/v1/external/training-plan')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ sessions: [] }) });
      }
      if (u.includes('/api/v1/external/summary')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ days: [] }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }

    const bridge = createWebDesktopBridge({
      kvStore: createMemoryKeyValueStore(),
      fetchFn: strictBrowserFetch,
    });
    const res = await bridge.loginRobur({
      email: 'anders@andrix.se',
      password: 'mittLosenord123',
      keepSignedIn: true,
    });
    expect(res.status).toBe('authenticated');
    expect(res.loggedIn).toBe(true);
    expect(res.athlete.ftpWatts).toBe(260);
  });
});
