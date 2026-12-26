import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWebDesktopBridge,
  createMemoryKeyValueStore,
} from '../src/renderer/web-desktop-bridge.js';
import { createLocalPwaServer } from '../src/main/local-pwa-server.js';

describe('Web & PWA Desktop Bridge (Smart App Control-free browser/PWA runtime)', () => {
  let kvStore;

  beforeEach(() => {
    kvStore = createMemoryKeyValueStore();
  });

  it('exposes usesNativeBlePicker=true, clamps athlete settings safely, and persists workouts/history/checkpoints', async () => {
    const bridge = createWebDesktopBridge({ kvStore, fetchFn: vi.fn(async () => ({ ok: false })) });

    expect(bridge.isWebPwa).toBe(true);
    expect(bridge.usesNativeBlePicker).toBe(true);

    const initial = await bridge.loadSettings();
    expect(initial.ftpWatts).toBe(200);
    expect(initial.loggedIn).toBe(false);

    // Clamp extreme values identically to Electron IPC security
    const updated = await bridge.saveSettings({
      ftpWatts: 9999,
      weightKg: 10,
      maxHr: 120,
      restingHr: 110,
      useSimulator: true,
    });
    expect(updated.ftpWatts).toBe(600);
    expect(updated.weightKg).toBe(35);
    expect(updated.maxHr).toBe(120);
    expect(updated.restingHr).toBe(105); // Math.min(110, maxHr - 15)
    expect(updated.useSimulator).toBe(true);

    // Custom workouts persistence
    const savedWorkouts = await bridge.saveCustomWorkout({
      id: 'custom-1',
      title: 'Morgonintervaller',
      source: 'custom',
      blocks: [],
    });
    expect(savedWorkouts).toHaveLength(1);
    expect((await bridge.listCustomWorkouts())[0].title).toBe('Morgonintervaller');
    expect(await bridge.deleteCustomWorkout('custom-1')).toHaveLength(0);

    // Isolated crash checkpoints (#46)
    await bridge.saveRideCheckpoint({
      rideId: 'ride-100',
      elapsedSec: 120,
      updatedAtMs: 1000,
      workout: { title: 'Pass A' },
      samples: [{ elapsedSec: 1, powerWatts: 200 }],
    });
    await bridge.saveRideCheckpoint({
      rideId: 'ride-200',
      elapsedSec: 300,
      updatedAtMs: 2000,
      workout: { title: 'Pass B' },
      samples: [{ elapsedSec: 1, powerWatts: 240 }],
    });

    const latestCp = await bridge.loadRideCheckpoint();
    expect(latestCp.rideId).toBe('ride-200');

    // Clearing ride-100 must NOT touch ride-200
    await bridge.clearRideCheckpoint('ride-100');
    expect((await bridge.loadRideCheckpoint('ride-200'))?.workout.title).toBe('Pass B');

    // Per-ride 1 Hz payloads & deduplicated history
    await bridge.saveCompletedRide({
      id: 'ride-200',
      workoutTitle: 'Pass B',
      samples: [{ elapsedSec: 1, powerWatts: 240 }],
    });
    await bridge.appendHistory({
      id: 'ride-200',
      title: 'Pass B',
      durationSec: 300,
      uploads: { robur: 'pending', strava: 'skipped' },
    });
    await bridge.updateRideUploads('ride-200', { robur: 'sent' });

    const hist = await bridge.listHistory();
    expect(hist).toHaveLength(1);
    expect(hist[0].uploads.robur).toBe('sent');
    expect((await bridge.getCompletedRide('ride-200'))?.samples).toHaveLength(1);

    // PR #82 desktop parity methods (warnings, update check, deleteRide, backup)
    expect(await bridge.consumeStorageWarnings()).toEqual([]);
    expect(await bridge.checkForUpdate()).toBeNull();
    const afterDelete = await bridge.deleteRide('ride-200');
    expect(afterDelete).toHaveLength(0);
    expect(await bridge.getCompletedRide('ride-200')).toBeNull();
  });

  it('acquires and releases Screen Wake Lock during active rides and blocks unsafe external URLs or oversized ZWO files', async () => {
    const release = vi.fn(async () => {});
    const requestWakeLock = vi.fn(async () => ({ release }));
    const openedUrls = [];

    const bridge = createWebDesktopBridge({
      kvStore,
      wakeLockApi: { request: requestWakeLock },
      openUrlFn: (url) => openedUrls.push(url),
      downloadFileFn: vi.fn(({ fileName }) => ({ saved: true, filePath: fileName })),
      fetchFn: vi.fn(async () => ({ ok: false })),
    });

    await bridge.setRideActive(true);
    expect(requestWakeLock).toHaveBeenCalledWith('screen');

    await bridge.setRideActive(false);
    expect(release).toHaveBeenCalledTimes(1);

    await bridge.openExternal('https://app.roburformaai.app');
    await bridge.openExternal('javascript:alert(1)');
    await bridge.openExternal('http://insecure.example.com');
    expect(openedUrls).toEqual(['https://app.roburformaai.app/']);

    const tcxRes = await bridge.saveTcxFile({
      defaultFileName: '../evil/2026-12-25-kickr.tcx',
      tcxXml: '<TrainingCenterDatabase/>',
    });
    expect(tcxRes).toEqual({ saved: true, filePath: '2026-12-25-kickr.tcx' });

    expect(() => bridge.assertSafeZwoSize(2_000_000)).toThrow(/för stor/i);
  });

  it('supports RoburformaAI API-key authentication & workout sync directly in browser PWA mode', async () => {
    const mockFetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith('/api/bridge/status')) {
        throw new TypeError('Failed to fetch');
      }
      if (u.endsWith('/api/v1/external/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ valid: true, scopes: ['read', 'write'], email: 'anders@robur.se' }),
        };
      }
      if (u.endsWith('/api/v1/external/profile')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ftp: 265, weight_kg: 76, max_hr: 184, resting_hr: 49 }),
        };
      }
      if (u.includes('/api/v1/external/summary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ days: [{ hrv: 68, sleep_hours: 7.8 }] }),
        };
      }
      if (u.includes('/api/v1/external/training-plan')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ sessions: [] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const bridge = createWebDesktopBridge({ kvStore, fetchFn: mockFetch });

    // Logging in by entering a RoburformaAI API key in password field (or apiKey)
    const loginRes = await bridge.loginRobur({
      email: 'anders@robur.se',
      password: 'rf_live_test_api_key_12345',
    });
    expect(loginRes.status).toBe('authenticated');
    expect(loginRes.loggedIn).toBe(true);
    expect(loginRes.athlete.ftpWatts).toBe(265);

    const bundle = await bridge.syncRoburWorkouts({ days: 14 });
    expect(bundle.athlete.ftpWatts).toBe(265);
    expect(bundle.readiness.hrv).toBe(68);

    const afterLogout = await bridge.logoutRobur();
    expect(afterLogout.loggedIn).toBe(false);
  });
});

describe('Local Signed Node + Edge PWA Server (Smart App Control compliant)', () => {
  let tmpDir;
  let serverInfo;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-pwa-srv-'));
  });

  afterEach(async () => {
    if (serverInfo?.close) {
      await serverInfo.close();
      serverInfo = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves PWA assets on 127.0.0.1, enforces anti-CSRF header on /api/bridge/*, and persists settings/rides on disk', async () => {
    serverInfo = await createLocalPwaServer({
      dataDir: tmpDir,
      port: 0,
    });

    expect(serverInfo.host).toBe('127.0.0.1');
    expect(serverInfo.port).toBeGreaterThan(0);

    // 1. Serves index.html and manifest.webmanifest
    const htmlRes = await fetch(`${serverInfo.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('RoburIndoorCycling');

    // 2. Rejects cross-site POST without X-Robur-Bridge header
    const csrfBlocked = await fetch(`${serverInfo.url}/api/bridge/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ftpWatts: 310 }),
    });
    expect(csrfBlocked.status).toBe(403);

    // 3. Connects WebDesktopBridge seamlessly over /api/bridge/*
    const bridge = createWebDesktopBridge({
      kvStore: createMemoryKeyValueStore(),
      bridgeBaseUrl: `${serverInfo.url}/api/bridge`,
      fetchFn: fetch,
    });

    const saved = await bridge.saveSettings({ ftpWatts: 285, weightKg: 75 });
    expect(saved.ftpWatts).toBe(285);

    const reloaded = await bridge.loadSettings();
    expect(reloaded.ftpWatts).toBe(285);
    expect(reloaded.weightKg).toBe(75);
  });
});
