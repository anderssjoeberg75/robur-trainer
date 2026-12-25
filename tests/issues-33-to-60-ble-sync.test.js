import { describe, it, expect, vi } from 'vitest';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';
import { StravaWebSessionService } from '../src/main/strava-web-session.js';
import { RoburAuthService } from '../src/core/robur-auth-service.js';

describe('BLE Control Generation Race, FTMS Read-Only, HR Reconnect & Strava Web Upload (#39, #44, #50, #57, #58)', () => {
  it('#44: prevents in-flight ERG write from poisoning cache when releaseLoad() runs mid-write', async () => {
    const writes = [];
    let resolveFirstErg = null;

    const controlChar = {
      startNotifications: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      writeValueWithResponse: vi.fn((buf) => {
        const arr = Array.from(new Uint8Array(buf.buffer || buf));
        writes.push(arr);
        if (arr[0] === 0x05 && !resolveFirstErg) {
          return new Promise((res) => {
            resolveFirstErg = res;
          });
        }
        return Promise.resolve();
      }),
    };
    const bikeChar = {
      startNotifications: vi.fn(async () => {}),
      addEventListener: vi.fn(),
    };

    const mgr = new BleHardwareManager({
      bluetooth: {
        requestDevice: vi.fn(async () => ({
          name: 'KICKR',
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

    // Start writing 250W (let microtask queue enter writeValueWithResponse), then pause/releaseLoad mid-write!
    const ergPromise = mgr.setErgTargetWatts(250);
    await Promise.resolve();
    const releasePromise = mgr.releaseLoad();
    resolveFirstErg();
    await Promise.all([ergPromise, releasePromise]);

    // Resuming at the same 250W MUST send 0x05 again!
    await mgr.setErgTargetWatts(250);
    const opcodes = writes.map((w) => w[0]);
    expect(opcodes).toEqual([0x05, 0x11, 0x05]);
  });

  it('#58: supports FTMS read-only bikes without 0x2AD9 and disconnects GATT cleanly on unsupported devices', async () => {
    const bikeChar = {
      startNotifications: vi.fn(async () => {}),
      addEventListener: vi.fn(),
    };

    const mgrReadOnly = new BleHardwareManager({
      bluetooth: {
        requestDevice: vi.fn(async () => ({
          name: 'Stages Bike ReadOnly',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          gatt: {
            connected: true,
            disconnect: vi.fn(),
            connect: vi.fn(async () => ({
              getPrimaryService: vi.fn(async (svc) => {
                if (svc === 0x1826) {
                  return {
                    getCharacteristic: vi.fn(async (u) => {
                      if (u === 0x2ad2) return bikeChar;
                      throw new Error('0x2AD9 not supported');
                    }),
                  };
                }
                throw new Error('0x1818 not supported');
              }),
            })),
          },
        })),
      },
    });

    const info = await mgrReadOnly.connectTrainer();
    expect(info.protocol).toBe('FTMS_READONLY');
    expect(info.canControl).toBe(false);
    expect(mgrReadOnly.canControl).toBe(false);

    // Completely unsupported device -> must disconnect GATT on failure!
    const badDevice = {
      name: 'Unsupported BLE',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      gatt: {
        connected: true,
        disconnect: vi.fn(() => {
          badDevice.gatt.connected = false;
        }),
        connect: vi.fn(async () => ({
          getPrimaryService: vi.fn(async () => {
            throw new Error('No cycling services');
          }),
        })),
      },
    };
    const mgrFail = new BleHardwareManager({
      bluetooth: { requestDevice: vi.fn(async () => badDevice) },
    });
    await expect(mgrFail.connectTrainer()).rejects.toThrow();
    expect(badDevice.gatt.disconnect).toHaveBeenCalledTimes(1);
    expect(badDevice.gatt.connected).toBe(false);
    expect(mgrFail.trainerDevice).toBeNull();
  });

  it('#57: auto-reconnects dropped Heart Rate strap and notifies when trainer reconnect fails', async () => {
    vi.useFakeTimers();
    try {
      let hrDisconnectCb = null;
      let hrConnectCount = 0;
      const hrDisconnectNotices = [];
      const reconnectFailures = [];

      const hrDevice = {
        name: 'Polar H10',
        addEventListener: vi.fn((evt, fn) => {
          if (evt === 'gattserverdisconnected') hrDisconnectCb = fn;
        }),
        removeEventListener: vi.fn(),
        gatt: {
          connected: true,
          disconnect: vi.fn(),
          connect: vi.fn(async () => {
            hrConnectCount += 1;
            hrDevice.gatt.connected = true;
            return {
              getPrimaryService: vi.fn(async () => ({
                getCharacteristic: vi.fn(async () => ({
                  startNotifications: vi.fn(async () => {}),
                  addEventListener: vi.fn(),
                })),
              })),
            };
          }),
        },
      };

      let trainerDisconnectCb = null;
      let failTrainerReconnect = false;
      const trainerDevice = {
        name: 'KICKR',
        addEventListener: vi.fn((evt, fn) => {
          if (evt === 'gattserverdisconnected') trainerDisconnectCb = fn;
        }),
        removeEventListener: vi.fn(),
        gatt: {
          connected: true,
          disconnect: vi.fn(),
          connect: vi.fn(async () => {
            if (failTrainerReconnect) throw new Error('Trainer powered off');
            return {
              getPrimaryService: vi.fn(async () => ({
                getCharacteristic: vi.fn(async () => ({
                  startNotifications: vi.fn(async () => {}),
                  addEventListener: vi.fn(),
                  writeValueWithResponse: vi.fn(async () => {}),
                })),
              })),
            };
          }),
        },
      };

      let pickHr = true;
      const mgr = new BleHardwareManager({
        autoReconnect: true,
        bluetooth: {
          requestDevice: vi.fn(async () => (pickHr ? hrDevice : trainerDevice)),
        },
        onHrDisconnect: () => hrDisconnectNotices.push(true),
        onReconnectFailed: (kind) => reconnectFailures.push(kind),
      });

      await mgr.connectHeartRate();
      expect(hrConnectCount).toBe(1);

      // Simulate unexpected HR strap drop -> should reconnect after 1s!
      hrDevice.gatt.connected = false;
      hrDisconnectCb();
      expect(hrDisconnectNotices.length).toBe(1);
      await vi.advanceTimersByTimeAsync(1200);
      expect(hrConnectCount).toBe(2);

      // Simulate trainer disconnect where all 4 fast retries fail -> notifies onReconnectFailed!
      pickHr = false;
      await mgr.connectTrainer();
      failTrainerReconnect = true;
      trainerDevice.gatt.connected = false;
      trainerDisconnectCb();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(reconnectFailures).toContain('trainer');

      mgr.disconnectAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#50: ignores pre-existing Strava activity links and errors instead of pending when Save button never appears', async () => {
    // 1. Pre-existing link /activities/111 must NOT cause false early completion; waits for new /activities/999 after Save!
    const mockWinKnownLink = {
      isDestroyed: () => false,
      destroy: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: {
        getURL: () => 'https://www.strava.com/upload/select',
        debugger: {
          attach: vi.fn(),
          detach: vi.fn(),
          sendCommand: vi.fn(async (m) =>
            m === 'DOM.getDocument' ? { root: { nodeId: 1 } } : { nodeId: 2 }
          ),
        },
        executeJavaScript: vi
          .fn()
          .mockResolvedValueOnce({
            ready: true,
            knownLinks: ['https://www.strava.com/activities/111'],
          })
          // Poll 1: old link 111 seen before save -> ignored!
          .mockResolvedValueOnce({
            done: true,
            activityUrl: 'https://www.strava.com/activities/111',
          })
          // Poll 2: save clicked
          .mockResolvedValueOnce({ saving: true })
          // Poll 3: new activity 999 appears!
          .mockResolvedValueOnce({
            done: true,
            activityUrl: 'https://www.strava.com/activities/999',
          }),
      },
    };

    const svc1 = new StravaWebSessionService({
      windowFactory: () => mockWinKnownLink,
      initialState: { connected: true, athleteName: 'Anders' },
      uploadPollMs: 5,
      maxPollAttempts: 5,
    });
    const okRes = await svc1.uploadTcxActivity({ tcxXml: '<tcx/>', name: 'Pass' });
    expect(okRes.activityUrl).toBe('https://www.strava.com/activities/999');

    // 2. Page where Save button never appears -> must throw error, NOT return pending: true!
    const mockWinNoSave = {
      isDestroyed: () => false,
      destroy: vi.fn(),
      loadURL: vi.fn(async () => {}),
      webContents: {
        getURL: () => 'https://www.strava.com/upload/select',
        debugger: {
          attach: vi.fn(),
          detach: vi.fn(),
          sendCommand: vi.fn(async (m) =>
            m === 'DOM.getDocument' ? { root: { nodeId: 1 } } : { nodeId: 2 }
          ),
        },
        executeJavaScript: vi
          .fn()
          .mockResolvedValueOnce({ ready: true, knownLinks: [] })
          .mockResolvedValue({ waiting: true }),
      },
    };

    const svc2 = new StravaWebSessionService({
      windowFactory: () => mockWinNoSave,
      initialState: { connected: true, athleteName: 'Anders' },
      uploadPollMs: 5,
      maxPollAttempts: 2,
    });
    await expect(
      svc2.uploadTcxActivity({ tcxXml: '<tcx/>', name: 'Stuck Pass' })
    ).rejects.toThrow(/blev inte sparat/i);
  });

  it('#39: checkSession throws on HTTP 503 instead of returning null', async () => {
    const auth503 = new RoburAuthService({
      sessionCookie: 'session_token=valid_cookie',
      fetchFn: vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({ detail: 'Tillfälligt nere' }),
      })),
    });
    await expect(auth503.checkSession()).rejects.toThrow(/503|Tillfälligt/i);

    const auth401 = new RoburAuthService({
      sessionCookie: 'session_token=expired_cookie',
      fetchFn: vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
      })),
    });
    expect(await auth401.checkSession()).toBeNull();
  });
});
