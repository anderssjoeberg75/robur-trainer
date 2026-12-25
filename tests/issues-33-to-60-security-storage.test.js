import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { cleanIpcError, detailToText } from '../src/core/format.js';
import {
  sameFileUrl,
  assertTrustedIpcSender,
  sanitizeSettingsPatch,
} from '../src/main/ipc-security.js';
import { AppStorage } from '../src/main/storage.js';
import {
  isStravaAuthenticatedUrl,
  isAllowedAuthNavigationUrl,
} from '../src/main/strava-web-session.js';
import { StravaClient } from '../src/core/strava-client.js';
import { sanitizeSessionCookie } from '../src/core/robur-auth-service.js';
import { finalizeWorkout, isValidHrZones } from '../src/core/workout-parser.js';

describe('Security, Storage, PKCE, Checkpoints & File URL Hardening (#33-#38, #40-#43, #46, #47, #51, #52, #54, #59, #60)', () => {
  it('#33: encrypts sessionCookie at rest even with fallback local cipher and rejects tampered Cookie headers', () => {
    expect(sanitizeSessionCookie('session_token=abc_123.XYZ-9')).toBe(
      'session_token=abc_123.XYZ-9'
    );
    expect(sanitizeSessionCookie('session_token=abc;\r\nX-Evil: 1')).toBe('');
    expect(sanitizeSessionCookie('other_cookie=abc')).toBe('');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-cookie-enc-'));
    // Even without OS DPAPI cipher injected, fallback AES-256-GCM must encrypt secrets on disk
    const store = new AppStorage({ baseDir: tmpDir, cipher: null });
    store.saveRoburSession({
      email: 'a@b.se',
      sessionCookie: 'session_token=ultra_secret_token_999',
    });
    const rawJson = fs.readFileSync(path.join(tmpDir, 'robur-session.json'), 'utf8');
    expect(rawJson).not.toContain('ultra_secret_token_999');
    expect(store.loadRoburSession().sessionCookie).toBe('session_token=ultra_secret_token_999');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('#34, #35, #37, #38 & #59: removes unused console/IPC surfaces and uses crypto hex IDs', () => {
    const srcRoot = path.resolve(import.meta.dirname, '..', 'src');
    const scriptsRoot = path.resolve(import.meta.dirname, '..', 'scripts');

    const mainCode = fs.readFileSync(path.join(srcRoot, 'main', 'main.js'), 'utf8');
    const preloadCode = fs.readFileSync(path.join(srcRoot, 'main', 'preload.cjs'), 'utf8');
    expect(mainCode).not.toContain('pendingLoginPassword');
    expect(mainCode).not.toContain('quickStravaFileUpload');
    expect(mainCode).not.toContain('strava:quick-file-upload');
    expect(preloadCode).not.toContain('quickStravaFileUpload');

    const genIconCode = fs.readFileSync(path.join(scriptsRoot, 'generate-icon.js'), 'utf8');
    const launchCode = fs.readFileSync(path.join(scriptsRoot, 'launch.js'), 'utf8');
    expect(genIconCode).not.toContain('console.log');
    expect(launchCode).not.toContain('console.error');

    const wo = finalizeWorkout({
      title: 'Crypto ID check',
      rawBlocks: [{ durationSec: 60, powerStartPct: 0.6 }],
    });
    expect(wo.id).toMatch(/^wo-\d+-[0-9a-f]{8}$/);
  });

  it('#43: clears legacy encryptedApiKeyBase64 completely on logout / new login', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-clear-key-'));
    const store = new AppStorage({
      baseDir: tmpDir,
      cipher: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
      },
    });

    store.saveSettings({ ftpWatts: 250, apiKey: 'hck_legacy_v1_key' });
    expect(store.loadSettings().apiKey).toBe('hck_legacy_v1_key');

    // Clear legacy key as done on logout and email/password login
    store.saveSettings({ apiKey: '' });
    expect(store.loadSettings().apiKey).toBe('');
    const rawSettings = JSON.parse(fs.readFileSync(path.join(tmpDir, 'settings.json'), 'utf8'));
    expect(rawSettings.encryptedApiKeyBase64).toBeUndefined();

    // clearApiKey is no longer accepted in sanitizeSettingsPatch
    expect(sanitizeSettingsPatch({ clearApiKey: true }).clearApiKey).toBeUndefined();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('#40, #41, #46 & #51: retries EBUSY without data loss, deduplicates >100 rides with full samples, and isolates checkpoints per ride', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-resilient-io-'));
    const store = new AppStorage({ baseDir: tmpDir });

    // Seed 130 rides (#41: must keep all 130, and deduplicate same id #40)
    for (let i = 1; i <= 130; i++) {
      store.appendRideHistory({ id: `ride-${1000 + i}`, title: `Pass ${i}`, tss: i });
    }
    store.appendRideHistory({ id: 'ride-1130', title: 'Pass 130 Updated', tss: 999 });
    const allRides = store.loadRideHistory();
    expect(allRides.length).toBe(130);
    expect(allRides[0].title).toBe('Pass 130 Updated');
    expect(allRides[0].tss).toBe(999);

    // Save & load full ride payload for offline retry / later TCX export (#41)
    store.saveCompletedRide({
      id: 'ride-1130',
      workoutTitle: 'Pass 130 Updated',
      startedAtIso: '2026-12-25T07:00:00.000Z',
      rideSource: 'hardware',
      summary: { durationSec: 60, tss: 999 },
      samples: [{ elapsedSec: 1, powerWatts: 220 }],
    });
    expect(store.loadCompletedRide('ride-1130')?.samples.length).toBe(1);
    expect(() => store.saveCompletedRide({ id: '../evil', samples: [] })).toThrow(/Ogiltigt/);

    store.updateRideUploadStatus('ride-1130', { robur: 'sent', strava: 'error' });
    expect(store.loadRideHistory()[0].uploads).toEqual({ robur: 'sent', strava: 'error' });

    // Simulate transient EBUSY once on readFileSync -> must retry, NOT create .corrupt, keep all 130! (#51)
    const origRead = fs.readFileSync;
    let busyCount = 1;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
      if (String(p).endsWith('ride-history.json') && busyCount > 0) {
        busyCount -= 1;
        const err = new Error('Resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origRead(p, enc);
    });

    expect(store.loadRideHistory().length).toBe(130);
    expect(fs.readdirSync(tmpDir).some((f) => f.includes('.corrupt-'))).toBe(false);

    // Persistent EBUSY -> must throw instead of returning [] and overwriting healthy data! (#51)
    busyCount = 99;
    expect(() => store.loadRideHistory()).toThrow(/EBUSY|busy/i);
    readSpy.mockRestore();
    expect(store.loadRideHistory().length).toBe(130);

    // Per-ride isolated crash checkpoints (#46)
    store.saveActiveRideCheckpoint({
      rideId: 'ride-100',
      elapsedSec: 1500,
      workout: { title: 'Old Crashed Ride' },
      samples: [{ elapsedSec: 1, powerWatts: 200 }],
    });
    store.saveActiveRideCheckpoint({
      rideId: 'ride-200',
      elapsedSec: 15,
      workout: { title: 'New Ride' },
      samples: [{ elapsedSec: 1, powerWatts: 180 }],
    });
    // Both checkpoints exist; discarding ride-100 leaves ride-200 intact!
    expect(store.listActiveRideCheckpoints().length).toBe(2);
    store.clearActiveRideCheckpoint('ride-100');
    const remaining = store.listActiveRideCheckpoints();
    expect(remaining.length).toBe(1);
    expect(remaining[0].rideId).toBe('ride-200');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('#47: validates and persists custom HR zones from RoburformaAI until maxHr/restingHr changes', () => {
    const validCustom = [
      { zone: 1, name: 'Z1', min_bpm: 90, max_bpm: 119 },
      { zone: 2, name: 'Z2', min_bpm: 120, max_bpm: 139 },
      { zone: 3, name: 'Z3', min_bpm: 140, max_bpm: 154 },
      { zone: 4, name: 'Z4', min_bpm: 155, max_bpm: 169 },
      { zone: 5, name: 'Z5', min_bpm: 170, max_bpm: 188 },
    ];
    expect(isValidHrZones(validCustom)).toBe(true);
    expect(isValidHrZones([{ zone: 1, min_bpm: 150, max_bpm: 120 }])).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-hrzones-'));
    const store = new AppStorage({ baseDir: tmpDir });
    store.saveSettings({ customHrZones: validCustom });
    expect(store.loadSettings().customHrZones).toEqual(validCustom);

    store.saveSettings({ customHrZones: null });
    expect(store.loadSettings().customHrZones).toBeNull();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('#42 & #52: enforces strict Strava/auth hostnames and normalizes encoded file:// URLs (~, %, [, ])', () => {
    expect(isStravaAuthenticatedUrl('https://evilstrava.com/dashboard')).toBe(false);
    expect(isStravaAuthenticatedUrl('http://www.strava.com/dashboard')).toBe(false);
    expect(isStravaAuthenticatedUrl('https://www.strava.com/dashboard')).toBe(true);

    expect(isAllowedAuthNavigationUrl('https://www.strava.com/login', 'strava')).toBe(true);
    expect(isAllowedAuthNavigationUrl('https://accounts.google.com/signin', 'strava')).toBe(true);
    expect(isAllowedAuthNavigationUrl('https://evil.example/phish', 'strava')).toBe(false);
    expect(isAllowedAuthNavigationUrl('http://app.roburformaai.app/', 'robur')).toBe(false);
    expect(isAllowedAuthNavigationUrl('https://app.roburformaai.app/login', 'robur')).toBe(true);

    // #52: ~ vs %7E, [1], and %25 paths
    expect(
      sameFileUrl(
        'file:///C:/Users/ANDERS~1/App/index.html',
        'file:///C:/Users/ANDERS%7E1/App/index.html#cockpit'
      )
    ).toBe(true);
    expect(
      sameFileUrl(
        'file:///C:/Test%20%5B1%5D%20100%25/index.html',
        'file:///C:/Test%20[1]%20100%25/index.html'
      )
    ).toBe(true);
    expect(
      sameFileUrl('file:///C:/App/index.html', 'file:///C:/App/other.html')
    ).toBe(false);
    expect(
      sameFileUrl('file:///C:/App/index.html', 'https://app.roburformaai.app/index.html')
    ).toBe(false);

    expect(() =>
      assertTrustedIpcSender(
        { senderFrame: { url: 'file:///C:/Users/ANDERS%7E1/index.html' } },
        'file:///C:/Users/ANDERS~1/index.html'
      )
    ).not.toThrow();
  });

  it('#54 & #60: strips technical Electron IPC prefixes, formats array details, and enforces OAuth PKCE S256', async () => {
    expect(
      cleanIpcError(
        new Error("Error invoking remote method 'robur:verify-mfa': Error: Fel tvåfaktorskod.")
      )
    ).toBe('Fel tvåfaktorskod.');
    expect(detailToText([{ msg: 'Ogiltig e-post' }, { msg: 'För kort lösenord' }])).toBe(
      'Ogiltig e-post, För kort lösenord'
    );

    const pkce = StravaClient.generatePkcePair();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallengeMethod).toBe('S256');

    const authUrl = StravaClient.buildAuthorizeUrl({
      clientId: '12345',
      redirectUri: 'http://127.0.0.1:54321/strava/callback',
      state: 'st_1',
      codeChallenge: pkce.codeChallenge,
    });
    expect(authUrl).toContain(`code_challenge=${encodeURIComponent(pkce.codeChallenge)}`);
    expect(authUrl).toContain('code_challenge_method=S256');

    // Non-loopback insecure HTTP redirect_uri must be rejected (#60)
    expect(() =>
      StravaClient.buildAuthorizeUrl({
        clientId: '12345',
        redirectUri: 'http://attacker.com/callback',
        codeChallenge: pkce.codeChallenge,
      })
    ).toThrow(/redirectUri/i);

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'a',
        refresh_token: 'r',
        expires_at: 1900000000,
        athlete: { firstname: 'Anders' },
      }),
    }));
    await StravaClient.exchangeCode({
      clientId: '12345',
      clientSecret: 'sec',
      code: 'c_1',
      codeVerifier: pkce.codeVerifier,
      fetchFn: mockFetch,
    });
    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(sentBody.code_verifier).toBe(pkce.codeVerifier);
  });
});
