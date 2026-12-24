import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';
import { AppStorage } from '../src/main/storage.js';

describe('BleHardwareManager (Serialized GATT Control & Wahoo KICKR + HR)', () => {
  it('connects to FTMS Wahoo KICKR, requests control, serializes ERG GATT writes, and parses notifications', async () => {
    const writtenPayloads = [];
    let notifyHandler = null;

    const mockControlChar = {
      startNotifications: vi.fn(async () => mockControlChar),
      addEventListener: vi.fn(),
      writeValueWithResponse: vi.fn(async (buf) => {
        // Simulate 15ms BLE GATT write latency to verify no concurrent write collision
        await new Promise((r) => setTimeout(r, 15));
        writtenPayloads.push(Array.from(new Uint8Array(buf.buffer || buf)));
      }),
    };

    const mockBikeDataChar = {
      startNotifications: vi.fn(async () => mockBikeDataChar),
      addEventListener: vi.fn((evt, fn) => {
        if (evt === 'characteristicvaluechanged') notifyHandler = fn;
      }),
    };

    const mockFtmsService = {
      getCharacteristic: vi.fn(async (uuid) => {
        if (uuid === 0x2ad2) return mockBikeDataChar;
        if (uuid === 0x2ad9) return mockControlChar;
        throw new Error('Unknown char');
      }),
    };

    const mockBluetooth = {
      requestDevice: vi.fn(async () => ({
        name: 'Wahoo KICKR A1B2',
        addEventListener: vi.fn(),
        gatt: {
          connected: true,
          connect: vi.fn(async () => ({
            getPrimaryService: vi.fn(async (svc) => {
              if (svc === 0x1826) return mockFtmsService;
              throw new Error('No service');
            }),
          })),
        },
      })),
    };

    const telemetryEvents = [];
    const mgr = new BleHardwareManager({
      bluetooth: mockBluetooth,
      onTelemetry: (t) => telemetryEvents.push(t),
    });

    const info = await mgr.connectTrainer();
    expect(info.name).toBe('Wahoo KICKR A1B2');
    expect(info.protocol).toBe('FTMS');

    // Fire two rapid ERG target changes simultaneously — must serialize cleanly after 0x00 & 0x07
    await Promise.all([mgr.setErgTargetWatts(180), mgr.setErgTargetWatts(220)]);

    expect(writtenPayloads[0]).toEqual([0x00]); // Request Control
    expect(writtenPayloads[1]).toEqual([0x07]); // Start / Resume
    expect(writtenPayloads[2]).toEqual([0x05, 180, 0x00]);
    expect(writtenPayloads[3]).toEqual([0x05, 220, 0x00]);

    // Simulate FTMS 0x2AD2 notification (Speed 32.00 km/h, Cadence 90 rpm, Power 220 W)
    const frame = new Uint8Array([0x44, 0x00, 0x80, 0x0c, 0xb4, 0x00, 0xdc, 0x00]);
    notifyHandler({ target: { value: new DataView(frame.buffer) } });

    expect(telemetryEvents.at(-1).powerWatts).toBe(220);
    expect(telemetryEvents.at(-1).cadenceRpm).toBe(90);
  });
});

describe('AppStorage (Local Desktop Config, Encrypted API Key & Ride History)', () => {
  it('persists athlete settings, encrypts/decrypts API key, and stores ride history', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-trainer-test-'));
    const store = new AppStorage({
      baseDir: tmpDir,
      cipher: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
      },
    });

    store.saveSettings({ ftpWatts: 240, weightKg: 77, apiKey: 'hck_secret_999' });
    const loaded = store.loadSettings();
    expect(loaded.ftpWatts).toBe(240);
    expect(loaded.apiKey).toBe('hck_secret_999');

    // Verify raw file on disk does NOT contain plaintext hck_secret_999
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'settings.json'), 'utf8');
    expect(rawDisk).not.toContain('hck_secret_999');

    store.appendRideHistory({ id: 'ride-1', title: 'Sweet Start', tss: 72 });
    expect(store.loadRideHistory().length).toBe(1);
    expect(store.loadRideHistory()[0].title).toBe('Sweet Start');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
