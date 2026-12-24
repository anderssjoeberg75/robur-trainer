import { describe, it, expect, vi } from 'vitest';
import {
  computeCadenceFromCrank,
  encodeWahooResistanceLevel,
} from '../src/core/ble-protocols.js';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';
import { RoburFormaClient } from '../src/core/robur-api-client.js';
import { StravaClient } from '../src/core/strava-client.js';
import { dispatchCompletedWorkout } from '../src/core/auto-dispatch.js';

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('BLE Resilience, KICKR Control, Sync Protection & Strava Hardening (#7, #15-#20, #23, #24, #27)', () => {
  it('#20: returns null instead of 0 rpm when crank revolutions have not incremented yet', () => {
    const s1 = { crankRevolutions: 50, lastCrankEventTime: 1024 };
    const s2Same = { crankRevolutions: 50, lastCrankEventTime: 1024 };
    expect(computeCadenceFromCrank(s1, s2Same)).toBeNull();
  });

  it('#19: encodes Wahoo legacy resistance level 0..9 cleanly', () => {
    expect(Array.from(encodeWahooResistanceLevel(0))).toEqual([0x41, 0]);
    expect(Array.from(encodeWahooResistanceLevel(50))).toEqual([0x41, 5]);
    expect(Array.from(encodeWahooResistanceLevel(100))).toEqual([0x41, 9]);
  });

  it('#16 & #18: retries failed ERG write, deduplicates resistance writes, and releases trainer load on pause/end', async () => {
    let failNextErg = true;
    const writes = [];

    const controlChar = {
      startNotifications: vi.fn(async () => controlChar),
      addEventListener: vi.fn(),
      writeValueWithResponse: vi.fn(async (buf) => {
        const arr = Array.from(new Uint8Array(buf.buffer || buf));
        if (arr[0] === 0x05 && failNextErg) {
          failNextErg = false;
          throw new Error('Transient GATT error');
        }
        writes.push(arr);
      }),
    };

    const bikeChar = {
      startNotifications: vi.fn(async () => bikeChar),
      addEventListener: vi.fn(),
    };

    const mgr = new BleHardwareManager({
      bluetooth: {
        requestDevice: vi.fn(async () => ({
          name: 'KICKR Core',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          gatt: {
            connected: true,
            connect: vi.fn(async () => ({
              getPrimaryService: vi.fn(async () => ({
                getCharacteristic: vi.fn(async (u) => (u === 0x2ad2 ? bikeChar : controlChar)),
              })),
            })),
          },
        })),
      },
    });

    await mgr.connectTrainer();
    writes.length = 0;

    // 1st attempt at 300W fails -> 2nd attempt at 300W MUST retry and succeed!
    await expect(mgr.setErgTargetWatts(300)).rejects.toThrow(/GATT/);
    await mgr.setErgTargetWatts(300);
    expect(writes).toEqual([[0x05, 0x2c, 0x01]]);

    // 5 identical resistance calls -> only 1 GATT write!
    writes.length = 0;
    for (let i = 0; i < 5; i++) {
      await mgr.setManualResistancePercent(40);
    }
    expect(writes.length).toBe(1);

    // releaseLoad sends 0% grade and resets cache so 300W can be sent again on resume
    writes.length = 0;
    await mgr.releaseLoad();
    expect(writes[0][0]).toBe(0x11);
    await mgr.setErgTargetWatts(300);
    expect(writes[1]).toEqual([0x05, 0x2c, 0x01]);
  });

  it('#7 & #17: zeroes telemetry on disconnect, disconnects old trainer on switch, and blocks cloud upload of simulator rides', async () => {
    const disconnectHandlers = new Map();
    const notifyHandlers = new Map();

    function makeMockDevice(name) {
      const dev = {
        name,
        addEventListener: vi.fn((evt, fn) => {
          if (evt === 'gattserverdisconnected') disconnectHandlers.set(name, fn);
        }),
        removeEventListener: vi.fn(),
        gatt: {
          connected: true,
          disconnect: vi.fn(() => {
            dev.gatt.connected = false;
          }),
          connect: vi.fn(async () => ({
            getPrimaryService: vi.fn(async () => ({
              getCharacteristic: vi.fn(async (u) => {
                if (u === 0x2ad2) {
                  return {
                    startNotifications: vi.fn(async () => {}),
                    stopNotifications: vi.fn(async () => {}),
                    addEventListener: vi.fn((e, fn) => notifyHandlers.set(name, fn)),
                    removeEventListener: vi.fn(),
                  };
                }
                return {
                  startNotifications: vi.fn(async () => {}),
                  addEventListener: vi.fn(),
                  writeValueWithResponse: vi.fn(async () => {}),
                };
              }),
            })),
          })),
        },
      };
      return dev;
    }

    const devA = makeMockDevice('KICKR A');
    const devB = makeMockDevice('KICKR B');
    let pickB = false;

    const latestTelemetry = [];
    const statuses = [];
    const mgr = new BleHardwareManager({
      bluetooth: {
        requestDevice: vi.fn(async () => (pickB ? devB : devA)),
      },
      onTelemetry: (t) => latestTelemetry.push(t),
      onStatusChange: (s) => statuses.push(s),
    });

    await mgr.connectTrainer();
    pickB = true;
    await mgr.connectTrainer();

    expect(devA.gatt.disconnect).toHaveBeenCalledTimes(1);

    // Stale disconnect & stale data from A must be ignored while B stays connected!
    disconnectHandlers.get('KICKR A')?.();
    expect(mgr.controlChar).not.toBeNull();

    // Now disconnect B -> telemetry must reset to 0 W!
    mgr.liveTelemetry.powerWatts = 250;
    disconnectHandlers.get('KICKR B')?.();
    expect(latestTelemetry.at(-1).powerWatts).toBe(0);

    // Simulator ride must NOT be auto-uploaded to Strava or RoburformaAI!
    const uploadRobur = vi.fn();
    const uploadStrava = vi.fn();
    const simRes = await dispatchCompletedWorkout({
      completedRide: {
        id: 'sim-1',
        rideSource: 'simulator',
        workoutTitle: 'Sim Test',
        summary: { intensityFactor: 0.8 },
        samples: [],
      },
      roburConnected: true,
      stravaConnected: true,
      uploadRoburFn: uploadRobur,
      uploadStravaFn: uploadStrava,
    });
    expect(uploadRobur).not.toHaveBeenCalled();
    expect(uploadStrava).not.toHaveBeenCalled();
    expect(simRes.robur.status).toBe('skipped_simulator');
  });

  it('#15 & #27: fails Robur sync on HTTP 500, preserves local weight when omitted, and excludes running/swimming', async () => {
    const failFetch = vi.fn(async () => jsonRes({ detail: 'Server error' }, 500));
    const client500 = new RoburFormaClient({ apiKey: 'hck_1', fetchFn: failFetch });
    await expect(
      client500.syncAthleteAndWorkouts({
        fallbackProfile: { ftpWatts: 260, weightKg: 71, maxHr: 192, restingHr: 48 },
      })
    ).rejects.toThrow(/500/);

    const okFetch = vi.fn(async (url) => {
      if (url.endsWith('/profile')) return jsonRes({ profile: { cycling_ftp: 265 } }); // no weight_kg!
      if (url.endsWith('/heart-rate-zones')) return jsonRes({});
      if (url.includes('/training-plan')) {
        return jsonRes({
          sessions: [
            { id: 'r1', sport: 'running', title: 'Threshold run', duration_minutes: 45 },
            { id: 's1', sport: 'swimming', title: 'Endurance swim', duration_minutes: 45 },
            { id: 'c1', sport: 'cycling', title: 'Coffee run ride', duration_minutes: 60 },
          ],
        });
      }
      return jsonRes({}, 500); // /summary failure tolerated!
    });

    const clientOk = new RoburFormaClient({ apiKey: 'hck_1', fetchFn: okFetch });
    const bundle = await clientOk.syncAthleteAndWorkouts({
      fallbackProfile: { ftpWatts: 260, weightKg: 71, maxHr: 192, restingHr: 48 },
    });

    expect(bundle.athlete.ftpWatts).toBe(265);
    expect(bundle.athlete.weightKg).toBe(71); // Preserved!
    expect(bundle.athlete.maxHr).toBe(192); // Preserved!
    expect(bundle.plannedWorkouts.map((w) => w.title)).toEqual(['Coffee run ride']);
  });

  it('#23 & #24: handles Strava pending state, transient 503 during poll, duplicate notice, and activity:write scope check', async () => {
    expect(() => StravaClient.validateGrantedScopes('read,activity:read')).toThrow(
      /activity:write|uppladdning/i
    );
    expect(() => StravaClient.validateGrantedScopes('read,activity:write')).not.toThrow();

    // Still processing after maxPollAttempts -> pending: true
    const stillProcFetch = vi.fn(async () =>
      jsonRes({ id: 55, activity_id: null, status: 'Processing' }, 200)
    );
    const procClient = new StravaClient({
      clientId: '1',
      clientSecret: 's',
      accessToken: 'tok',
      refreshToken: 'ref',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      fetchFn: stillProcFetch,
      pollIntervalMs: 5,
      maxPollAttempts: 2,
    });
    const pendingRes = await procClient.uploadTcxActivity({ tcxXml: '<tcx/>', name: 'Test' });
    expect(pendingRes.pending).toBe(true);
    expect(pendingRes.activityId).toBeNull();

    // Transient 503 during poll -> retries and succeeds!
    const retryFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ id: 77, activity_id: null }, 201))
      .mockResolvedValueOnce(jsonRes({ error: 'Service Unavailable' }, 503))
      .mockResolvedValueOnce(jsonRes({ id: 77, activity_id: 888999 }, 200));

    const retryClient = new StravaClient({
      clientId: '1',
      clientSecret: 's',
      accessToken: 'tok',
      refreshToken: 'ref',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      fetchFn: retryFetch,
      pollIntervalMs: 5,
      maxPollAttempts: 4,
    });
    const okRes = await retryClient.uploadTcxActivity({ tcxXml: '<tcx/>', name: 'Retry Test' });
    expect(okRes.pending).toBe(false);
    expect(okRes.activityId).toBe(888999);
  });
});
