import { describe, it, expect } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  escHtml,
  fmtCardHours,
  localDateString,
} from '../src/core/format.js';
import {
  assertTrustedIpcSender,
  sanitizeSettingsPatch,
  safeBaseUrl,
  isSafeExternalUrl,
  assertMaxFileBytes,
} from '../src/main/ipc-security.js';
import { AppStorage } from '../src/main/storage.js';

describe('Security, Formatting, Dates & Storage Hardening (#1, #2, #3, #8, #10, #12, #22, #27)', () => {
  it('#1: escapes HTML special characters in untrusted strings', () => {
    const raw = '<img src=x onerror="alert(1)"><b>\'test\' & more</b>';
    const escaped = escHtml(raw);
    expect(escaped).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&lt;b&gt;&#39;test&#39; &amp; more&lt;/b&gt;'
    );
    expect(escaped).not.toContain('<');
    expect(escaped).not.toContain('>');
  });

  it('#27: formats 3590s as 1h00 instead of 0h60, and 5400s as 1h30', () => {
    expect(fmtCardHours(3590)).toBe('1h00');
    expect(fmtCardHours(5400)).toBe('1h30');
    expect(fmtCardHours(1800)).toBe('0h30');
  });

  it('#22: formats local calendar date without UTC midnight shift', () => {
    const localAfterMidnight = new Date(2026, 6, 1, 0, 30, 0); // July 1st 00:30 local time
    expect(localDateString(localAfterMidnight)).toBe('2026-07-01');
  });

  it('#2: verifies IPC senderFrame URL and rejects foreign or untrusted senders', () => {
    const appUrl = 'file:///C:/app/src/renderer/index.html';
    expect(() =>
      assertTrustedIpcSender(
        { senderFrame: { url: 'file:///C:/app/src/renderer/index.html#cockpit' } },
        appUrl
      )
    ).not.toThrow();

    expect(() =>
      assertTrustedIpcSender({ senderFrame: { url: 'https://evil.example/' } }, appUrl)
    ).toThrow(/Otillåten IPC-avsändare/);

    expect(() => assertTrustedIpcSender({}, appUrl)).toThrow(/Otillåten IPC-avsändare/);
  });

  it('#3 & #8: strips baseUrl from renderer settings:save and clamps athlete profile bounds', () => {
    const clean = sanitizeSettingsPatch({
      baseUrl: 'http://127.0.0.1:9999/steal',
      unknownField: 'evil',
      ftpWatts: -50,
      weightKg: 999,
      maxHr: 190,
      restingHr: 210, // higher than maxHr!
      useSimulator: 1,
    });

    expect(clean.baseUrl).toBeUndefined();
    expect(clean.unknownField).toBeUndefined();
    expect(clean.ftpWatts).toBe(60); // clamped min 60
    expect(clean.weightKg).toBe(200); // clamped max 200
    expect(clean.maxHr).toBe(190);
    expect(clean.restingHr).toBeLessThan(clean.maxHr);
    expect(clean.restingHr).toBeLessThanOrEqual(110);

    const defUrl = 'https://app.roburformaai.app/api/v1/external';
    expect(safeBaseUrl('http://app.roburformaai.app/api/v1/external', defUrl)).toBe(defUrl);
    expect(safeBaseUrl('https://attacker.example/api/v1/external', defUrl)).toBe(defUrl);
    expect(safeBaseUrl('https://app.roburformaai.app/api/v1/external', defUrl)).toBe(defUrl);

    expect(isSafeExternalUrl('https://www.strava.com/activities/123')).toBe(true);
    expect(isSafeExternalUrl('https://app.roburformaai.app')).toBe(true);
    expect(isSafeExternalUrl('file:///C:/Windows/System32/calc.exe')).toBe(false);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('http://evil.local/')).toBe(false);

    expect(() => assertMaxFileBytes(512_000, 1_048_576)).not.toThrow();
    expect(() => assertMaxFileBytes(2_000_000, 1_048_576)).toThrow(/för stor|1 MB/i);
  });

  it('#10: preserves athlete profile when DPAPI decryption fails and backs up corrupt history JSON', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-hardening-'));
    let shouldFailDecrypt = false;

    const cipher = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b) => {
        if (shouldFailDecrypt) throw new Error('DPAPI key unavailable');
        return b.toString('utf8').replace(/^enc:/, '');
      },
    };

    const store = new AppStorage({ baseDir: tmpDir, cipher });
    store.saveSettings({ ftpWatts: 310, weightKg: 74, apiKey: 'hck_keep_me' });

    // Simulate DPAPI failure on new Windows profile
    shouldFailDecrypt = true;
    const loaded = store.loadSettings();
    expect(loaded.ftpWatts).toBe(310);
    expect(loaded.weightKg).toBe(74);
    expect(loaded.apiKey).toBe('');
    expect(loaded.decryptionWarning).toBe(true);

    // Subsequent profile save without a new apiKey must NOT wipe existing encrypted ciphertext
    store.saveSettings({ ftpWatts: 315 });
    shouldFailDecrypt = false;
    expect(store.loadSettings().ftpWatts).toBe(315);
    expect(store.loadSettings().apiKey).toBe('hck_keep_me');

    // Corrupt ride-history.json must be preserved as .corrupt-*
    const histFile = path.join(tmpDir, 'ride-history.json');
    fs.writeFileSync(histFile, '{"broken_json": [1, 2', 'utf8');
    const hist = store.loadRideHistory();
    expect(hist).toEqual([]);
    const files = fs.readdirSync(tmpDir);
    expect(files.some((f) => f.startsWith('ride-history.json.corrupt-'))).toBe(true);

    // Active ride crash-recovery checkpoint (#12)
    store.saveActiveRideCheckpoint({ workoutId: 'w1', elapsedSec: 125, samples: [{ p: 200 }] });
    expect(store.loadActiveRideCheckpoint()?.elapsedSec).toBe(125);
    store.clearActiveRideCheckpoint();
    expect(store.loadActiveRideCheckpoint()).toBeNull();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
