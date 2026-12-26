import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeRoburPlannedWorkout,
  parseZwoWorkout,
} from '../src/core/workout-parser.js';
import {
  RoburFormaClient,
  isCyclingOrEnduranceSession,
} from '../src/core/robur-api-client.js';
import { RoburAuthService } from '../src/core/robur-auth-service.js';
import { AppStorage } from '../src/main/storage.js';
import { sanitizeSettingsPatch } from '../src/main/ipc-security.js';
import { configureWindowsDesktopIdentity } from '../src/main/windows-desktop.js';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';

describe('Batch 1: Security, Storage & Window Lifecycle (#92, #96, #97, #98, #109)', () => {
  let dir;
  let store;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-92-110-'));
    store = new AppStorage({ baseDir: dir });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('#92: parses a 500,000-character unclosed ZWO tag name in linear time (< 1 s)', () => {
    const t0 = performance.now();
    const malicious = `<workout><${'a'.repeat(500_000)}</workout>`;
    expect(() => parseZwoWorkout(malicious)).toThrow();
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('#96: restoreFrom and loadCustomWorkouts reject malformed workouts like blocks: [null] and preserve valid ones', () => {
    const validWorkout = {
      id: 'w-good',
      title: 'Bra pass',
      totalDurationSec: 600,
      blocks: [
        {
          type: 'steady',
          durationSec: 600,
          startSec: 0,
          endSec: 600,
          powerStartPct: 0.75,
          powerEndPct: 0.75,
        },
      ],
    };
    const badWorkout = { id: 'w-bad', title: 'Trasigt', blocks: [null] };

    const backupDir = path.join(dir, 'backup-src');
    fs.mkdirSync(path.join(backupDir, 'rides'), { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'custom-workouts.json'),
      JSON.stringify([validWorkout, badWorkout]),
      'utf8'
    );

    store.restoreFrom(backupDir);
    const afterRestore = store.loadCustomWorkouts();
    expect(afterRestore.map((w) => w.id)).toEqual(['w-good']);

    // Also test corrupt custom-workouts.json already on disk: backs up, warns, and filters out invalid
    fs.writeFileSync(
      path.join(dir, 'custom-workouts.json'),
      JSON.stringify([validWorkout, badWorkout]),
      'utf8'
    );
    const loaded = store.loadCustomWorkouts();
    expect(loaded.map((w) => w.id)).toEqual(['w-good']);
    expect(store.consumeWarnings().length).toBeGreaterThan(0);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('custom-workouts.json.corrupt-'))).toBe(true);
  });

  it('#97: restoreFrom downgrades queued/error/pending upload statuses to unknown while keeping sent/skipped_simulator and existing rows', () => {
    store.saveCompletedRide({ id: 'ride-1', workoutTitle: 'Befintligt', summary: {}, samples: [] });
    store.appendRideHistory({
      id: 'ride-1',
      title: 'Befintligt',
      uploads: { robur: 'queued', strava: 'sent' },
    });

    const backupDir = path.join(dir, 'backup-97');
    fs.mkdirSync(path.join(backupDir, 'rides'), { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'ride-history.json'),
      JSON.stringify([
        { id: 'ride-1', title: 'Gammal kopia', uploads: { robur: 'error', strava: 'error' } },
        { id: 'ride-2', title: 'Köat pass', uploads: { robur: 'queued', strava: 'pending' } },
        { id: 'ride-3', title: 'Felaktigt pass', uploads: { robur: 'error', strava: 'sent' } },
        {
          id: 'ride-4',
          title: 'Simpass',
          uploads: { robur: 'skipped_simulator', strava: 'skipped_simulator' },
        },
      ]),
      'utf8'
    );

    store.restoreFrom(backupDir);
    const byId = Object.fromEntries(store.loadRideHistory().map((r) => [r.id, r]));
    // Existing ride-1 untouched
    expect(byId['ride-1'].uploads).toEqual({ robur: 'queued', strava: 'sent' });
    // Restored queued/pending/error become unknown
    expect(byId['ride-2'].uploads).toEqual({ robur: 'unknown', strava: 'unknown' });
    expect(byId['ride-3'].uploads).toEqual({ robur: 'unknown', strava: 'sent' });
    // skipped_simulator preserved
    expect(byId['ride-4'].uploads).toEqual({
      robur: 'skipped_simulator',
      strava: 'skipped_simulator',
    });
  });

  it('#98: second-instance with a destroyed window does not throw and calls openMainWindow', () => {
    const handlers = {};
    const mockApp = {
      setAppUserModelId: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      quit: vi.fn(),
      on: vi.fn((evt, cb) => {
        handlers[evt] = cb;
      }),
    };
    const destroyedWindow = {
      isDestroyed: () => true,
      isMinimized: () => {
        throw new Error('Object has been destroyed');
      },
      restore: vi.fn(),
      focus: vi.fn(),
    };
    const openMainWindow = vi.fn();

    configureWindowsDesktopIdentity(mockApp, () => destroyedWindow, 'win32', openMainWindow);
    expect(() => handlers['second-instance']()).not.toThrow();
    expect(openMainWindow).toHaveBeenCalledTimes(1);
  });

  it('#109A: clearActiveRideCheckpoint keeps legacy active-ride.json when clearing another ride and removes it for matching ride', () => {
    const startedAtIso = '2026-12-20T10:00:00.000Z';
    const expectedLegacyId = `ride-${Date.parse(startedAtIso)}`;
    const legacyPath = path.join(dir, 'active-ride.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({ startedAtIso, samples: [{ elapsedSec: 1, powerWatts: 200 }] }),
      'utf8'
    );

    store.clearActiveRideCheckpoint('ride-999');
    expect(fs.existsSync(legacyPath)).toBe(true);

    store.clearActiveRideCheckpoint(expectedLegacyId);
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  it('#109B: loadRideHistory rebuilds history when ride-history.json is missing or has invalid non-array format like {}', () => {
    store.saveCompletedRide({
      id: 'ride-1001',
      workoutTitle: 'Saknad historik',
      startedAtIso: '2026-12-25T10:00:00.000Z',
      summary: { durationSec: 600, avgPowerWatts: 200 },
      samples: [],
    });

    // Missing ride-history.json -> rebuilds from rides/
    const rebuiltMissing = store.loadRideHistory();
    expect(rebuiltMissing.map((r) => r.id)).toEqual(['ride-1001']);

    // Non-array JSON `{}` -> backs up, warns, and rebuilds
    fs.writeFileSync(path.join(dir, 'ride-history.json'), '{}', 'utf8');
    const rebuiltObj = store.loadRideHistory();
    expect(rebuiltObj.map((r) => r.id)).toEqual(['ride-1001']);
    expect(store.consumeWarnings().length).toBeGreaterThan(0);
  });
});

describe('Batch 2: Parser, API & Sync (#94, #95, #99, #105, #107, #108)', () => {
  it('#94: rest/warmup words never drag interval work intensity down or steal rest duration', () => {
    const w1 = normalizeRoburPlannedWorkout({
      title: 'Intervaller',
      description: '6x4 min hårt, 2 min återhämtning',
      duration_minutes: 60,
    });
    const on1 = w1.blocks.filter((b) => b.type === 'interval_on');
    expect(on1).toHaveLength(6);
    expect(on1[0].powerStartPct).toBeGreaterThanOrEqual(0.75);

    const w2 = normalizeRoburPlannedWorkout({
      title: 'VO2max',
      description: '5x4 min återhämtning 3 min på 50%',
      duration_minutes: 60,
    });
    const on2 = w2.blocks.filter((b) => b.type === 'interval_on');
    const off2 = w2.blocks.filter((b) => b.type === 'interval_off');
    expect(on2[0].powerStartPct).toBeCloseTo(1.15, 2);
    expect(off2[0].durationSec).toBe(180);

    const w3 = normalizeRoburPlannedWorkout({
      title: 'Intervaller',
      description: '5x4 min vila 3 min på 50%',
      duration_minutes: 60,
    });
    const off3 = w3.blocks.filter((b) => b.type === 'interval_off');
    expect(off3[0].durationSec).toBe(180);

    const w4 = normalizeRoburPlannedWorkout({
      title: 'Tröskel',
      description: '10 min lugn uppvärmning, 4x8 min @ 105%',
      duration_minutes: 60,
    });
    const off4 = w4.blocks.filter((b) => b.type === 'interval_off');
    expect(off4[0].durationSec).toBe(240);
  });

  it('#95: handles sets, 30/15 short-short, multi-part warnings, av max HR, and h:mm:ss / seconds durations', () => {
    // 3x13x30s @ 120%, 15 s vila -> 39 work intervals
    const wSets = normalizeRoburPlannedWorkout({
      title: 'Rønnestad',
      description: '3x13x30s @ 120%, 15 s vila',
      duration_minutes: 60,
    });
    expect(wSets.blocks.filter((b) => b.type === 'interval_on')).toHaveLength(39);

    // 3 set av 10x30 s @ 120% -> 30 work intervals
    const wSets2 = normalizeRoburPlannedWorkout({
      title: 'Setpass',
      description: '3 set av 10x30 s @ 120%',
      duration_minutes: 60,
    });
    expect(wSets2.blocks.filter((b) => b.type === 'interval_on')).toHaveLength(30);

    // 3x(10x30 s @ 120%) -> 30 work intervals
    const wSets3 = normalizeRoburPlannedWorkout({
      title: 'Setpass parentes',
      description: '3x(10x30 s @ 120%)',
      duration_minutes: 60,
    });
    expect(wSets3.blocks.filter((b) => b.type === 'interval_on')).toHaveLength(30);

    // 3x10 min 30/15 @ 120% -> short 30s intervals, NOT 600s continuous blocks at 120%
    const wShort = normalizeRoburPlannedWorkout({
      title: '30/15',
      description: '3x10 min 30/15 @ 120%',
      duration_minutes: 60,
    });
    const shortOn = wShort.blocks.filter((b) => b.type === 'interval_on');
    expect(shortOn.length).toBeGreaterThanOrEqual(30);
    expect(shortOn[0].durationSec).toBe(30);

    // Multi-part intervals -> warns about unread second part
    const wMulti = normalizeRoburPlannedWorkout({
      title: 'Två delar',
      description: '3x8 min @ 100%, sedan 4x1 min @ 130%',
      duration_minutes: 60,
    });
    expect(wMulti.warnings.join(' ')).toMatch(/fler intervalldelar/i);

    // "90% av max" -> HR percentage, NOT 90% FTP
    const wHr = normalizeRoburPlannedWorkout({
      title: 'VO2max',
      description: '4x8 min i 90% av max',
      duration_minutes: 60,
    });
    expect(wHr.blocks.filter((b) => b.type === 'interval_on')[0].powerStartPct).toBeCloseTo(1.15, 2);

    // "1:30:00" and "5400 s" -> 90 minutes (5400 sec)
    const wHms = normalizeRoburPlannedWorkout({ title: 'Distans', duration: '1:30:00' });
    expect(wHms.totalDurationSec).toBe(5400);
    const wSecs = normalizeRoburPlannedWorkout({ title: 'Distans', duration: '5400 s' });
    expect(wSecs.totalDurationSec).toBe(5400);
  });

  it('#99: excludes running and swimming sessions when type is generic endurance/cardio/threshold', () => {
    expect(isCyclingOrEnduranceSession({ type: 'endurance', title: 'Löpning distans 45 min' })).toBe(false);
    expect(isCyclingOrEnduranceSession({ type: 'cardio', title: 'Simning teknik' })).toBe(false);
    expect(isCyclingOrEnduranceSession({ type: 'threshold', title: 'Löppass tröskel' })).toBe(false);
    expect(isCyclingOrEnduranceSession({ type: 'endurance', title: 'Distans Z2' })).toBe(true);
  });

  it('#105A: pingSession returning 401 for an old cookie does NOT wipe a newer login cookie', async () => {
    let resolvePing;
    const fetchFn = vi.fn(async (url) => {
      if (String(url).endsWith('/api/auth/ping')) {
        return new Promise((r) => {
          resolvePing = () => r({ ok: false, status: 401, json: async () => ({}) });
        });
      }
      if (String(url).endsWith('/api/auth/login')) {
        return {
          ok: true,
          status: 200,
          headers: {
            getSetCookie: () => ['healthchat_session=new_fresh_cookie_xyz; Path=/; HttpOnly'],
          },
          json: async () => ({ status: 'authenticated', email: 'a@b.se', profile: { cycling_ftp: 250 } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const auth = new RoburAuthService({ sessionCookie: 'healthchat_session=old_cookie_123', fetchFn });
    const pingPromise = auth.pingSession();
    await auth.login({ email: 'a@b.se', password: 'secret' });
    resolvePing();
    const pingResult = await pingPromise;

    expect(pingResult).toBe('unknown');
    expect(auth.sessionCookie).toBe('healthchat_session=new_fresh_cookie_xyz');
  });

  it('#107: uploadCompletedWorkout succeeds on HTTP 201/204 with empty body and still throws on HTTP 500', async () => {
    const samplePayload = {
      workoutTitle: 'Testpass',
      summary: {
        avgPowerWatts: 200,
        normalizedPowerWatts: 205,
        maxPowerWatts: 300,
        intensityFactor: 0.9,
        tss: 45,
        workKj: 500,
        durationMinutes: 45,
        distanceMeters: 20000,
        caloriesKcal: 500,
      },
    };
    const okClient = new RoburFormaClient({
      apiKey: 'hck_test_key',
      fetchFn: async () => new Response(null, { status: 201 }),
    });
    const res = await okClient.uploadCompletedWorkout(samplePayload);
    expect(res).toEqual({});

    const errClient = new RoburFormaClient({
      apiKey: 'hck_test_key',
      fetchFn: async () => new Response('fail', { status: 500 }),
    });
    await expect(errClient.uploadCompletedWorkout(samplePayload)).rejects.toThrow(/HTTP 500/);
  });

  it('#108: ZWO rejects distance-based runs, warns on run sportType, strips CDATA, and handles Unicode İ in titles', () => {
    expect(() =>
      parseZwoWorkout(
        '<workout_file><sportType>run</sportType><durationType>distance</durationType><workout><SteadyState Duration="5000" Power="0.8"/></workout></workout_file>'
      )
    ).toThrow(/meter/i);

    const runW = parseZwoWorkout(
      '<workout_file><name><![CDATA[Mitt & pass]]></name><sportType>run</sportType><workout><SteadyState Duration="600" Power="0.8"/></workout></workout_file>'
    );
    expect(runW.title).toBe('Mitt & pass');
    expect(runW.warnings.join(' ')).toMatch(/löppass/i);

    const unicodeW = parseZwoWorkout(
      '<workout_file><name>İİİİİ</name><workout><SteadyState Duration="600" Power="0.8"/></workout></workout_file>'
    );
    expect(unicodeW.title).toBe('İİİİİ');
  });
});

describe('Batch 3: Profile, BLE Rejections & Speed/Weight (#100, #103, #104)', () => {
  function createMockBleTrainer() {
    const listeners = {};
    const mkChar = (uuid) => ({
      uuid,
      startNotifications: vi.fn(async () => {}),
      writeValueWithResponse: vi.fn(async () => {}),
      addEventListener: (evt, cb) => {
        (listeners[uuid] ||= []).push(cb);
      },
      emit: (bytes) => {
        const dv = new DataView(Uint8Array.from(bytes).buffer);
        for (const cb of listeners[uuid] || []) cb({ target: { value: dv } });
      },
    });
    const bike = mkChar(0x2ad2);
    const control = mkChar(0x2ad9);
    const device = {
      name: 'KICKR MOCK',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      gatt: {
        connected: false,
        async connect() {
          this.connected = true;
          return {
            getPrimaryService: async (uuid) => {
              if (uuid !== 0x1826) throw new Error('no');
              return { getCharacteristic: async (c) => (c === 0x2ad9 ? control : bike) };
            },
          };
        },
      },
    };
    const bluetooth = { requestDevice: vi.fn(async () => device) };
    return { bluetooth, bike, control };
  }

  it('#100: sanitizeSettingsPatch keeps current ftpWatts when given null or empty string', () => {
    expect(sanitizeSettingsPatch({ ftpWatts: null }, { ftpWatts: 250 }).ftpWatts).toBe(250);
    expect(sanitizeSettingsPatch({ ftpWatts: '' }, { ftpWatts: 250 }).ftpWatts).toBe(250);
  });

  it('#103: warns once on FTMS 0x02 unsupported command and clears setpoint cache on 0x04 failure', async () => {
    const { bluetooth, control } = createMockBleTrainer();
    const warnings = [];
    const ble = new BleHardwareManager({
      bluetooth,
      onControlWarning: (m) => warnings.push(m),
    });
    await ble.connectTrainer();
    control.writeValueWithResponse.mockClear();

    // 10 consecutive 0x02 (op code not supported) for ERG (0x05) -> exactly 1 warning
    for (let i = 0; i < 10; i++) {
      control.emit([0x80, 0x05, 0x02]);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ERG/i);

    // 0x04 (operation failed) clears cached setpoint so same watt value is resent next tick
    await ble.setErgTargetWatts(220);
    expect(control.writeValueWithResponse).toHaveBeenCalledTimes(1);
    control.emit([0x80, 0x05, 0x04]);
    await ble.setErgTargetWatts(220);
    expect(control.writeValueWithResponse).toHaveBeenCalledTimes(2);
  });

  it('#104: keeps real device speed across split packets without speed and uses riderWeightKg when estimating speed', async () => {
    const { bluetooth, bike } = createMockBleTrainer();
    const samples = [];
    const ble = new BleHardwareManager({
      bluetooth,
      onTelemetry: (t) => samples.push(t),
    });
    await ble.connectTrainer();

    // Packet 1: MoreData=0 (speed present = 30.00 km/h -> 3000 = 0x0BB8 LE), InstantPower flag 0x0040 -> power=200W (0x00C8)
    bike.emit([0x40, 0x00, 0xb8, 0x0b, 0xc8, 0x00]);
    expect(samples.at(-1).speedKmh).toBe(30.0);

    // Packet 2: MoreData=1 (no speed in packet), InstantPower flag 0x0041 -> power=200W
    bike.emit([0x41, 0x00, 0xc8, 0x00]);
    expect(samples.at(-1).speedKmh).toBe(30.0);

    // Separate connection that never sends speed: speed depends on riderWeightKg
    const { bluetooth: bt2, bike: bike2 } = createMockBleTrainer();
    const s2 = [];
    const ble2 = new BleHardwareManager({ bluetooth: bt2, onTelemetry: (t) => s2.push(t) });
    ble2.riderWeightKg = 55;
    await ble2.connectTrainer();
    bike2.emit([0x41, 0x00, 0xc8, 0x00]);
    const lightSpeed = s2.at(-1).speedKmh;

    ble2.riderWeightKg = 110;
    bike2.emit([0x41, 0x00, 0xc8, 0x00]);
    const heavySpeed = s2.at(-1).speedKmh;
    expect(lightSpeed).toBeGreaterThan(heavySpeed);
  });
});
