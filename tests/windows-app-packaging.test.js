import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWindowsIcoFromPng, generateBrandPng } from '../src/main/icon-builder.js';
import { configureWindowsDesktopIdentity, WINDOWS_APP_ID } from '../src/main/windows-desktop.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('Windows Native App Packaging & Desktop Identity', () => {
  it('generates a valid 256x256 PNG and embeds it in a valid Windows .ICO header', () => {
    const png = generateBrandPng(256);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(png[2]).toBe(0x4e);
    expect(png[3]).toBe(0x47);

    const ico = buildWindowsIcoFromPng(png, 256);
    // ICO header: Reserved=0 (uint16), Type=1 (uint16), Count=1 (uint16)
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(1);
    // Width/Height 0 in ICONDIRENTRY represents 256px in Windows Vista+ ICO spec
    expect(ico.readUInt8(6)).toBe(0);
    expect(ico.readUInt8(7)).toBe(0);
    expect(ico.readUInt32LE(14)).toBe(png.length);
    expect(ico.readUInt32LE(18)).toBe(22);
  });

  it('configures Windows AppUserModelId and enforces single-instance window focus', () => {
    const setAppUserModelId = vi.fn();
    const quit = vi.fn();
    const eventHandlers = {};
    const mockApp = {
      setAppUserModelId,
      requestSingleInstanceLock: vi.fn(() => true),
      quit,
      on: vi.fn((evt, cb) => {
        eventHandlers[evt] = cb;
      }),
    };

    const focus = vi.fn();
    const restore = vi.fn();
    const mockWindow = {
      isMinimized: () => true,
      restore,
      focus,
    };

    const gotLock = configureWindowsDesktopIdentity(mockApp, () => mockWindow, 'win32');
    expect(gotLock).toBe(true);
    expect(setAppUserModelId).toHaveBeenCalledWith(WINDOWS_APP_ID);

    // Simulate user clicking Desktop shortcut a second time
    eventHandlers['second-instance']();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('quits duplicate second process immediately when single-instance lock is not acquired', () => {
    const quit = vi.fn();
    const mockApp = {
      setAppUserModelId: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => false),
      quit,
      on: vi.fn(),
    };
    const gotLock = configureWindowsDesktopIdentity(mockApp, () => null, 'win32');
    expect(gotLock).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('defines electron-builder NSIS Windows installer configuration in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('robur-indoor-cycling');
    expect(WINDOWS_APP_ID).toBe('app.roburformaai.roburindoorcycling');
    expect(pkg.build?.appId).toBe(WINDOWS_APP_ID);
    expect(pkg.build?.productName).toBe('RoburIndoorCycling');
    expect(pkg.build?.nsis?.shortcutName).toBe('RoburIndoorCycling');
    expect(pkg.build?.nsis?.createDesktopShortcut).toBe(true);
    expect(pkg.build?.nsis?.createStartMenuShortcut).toBe(true);
  });
});
