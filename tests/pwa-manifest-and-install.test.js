import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPwaInstallController,
  shouldUseCustomElectronBleModal,
} from '../src/renderer/pwa-install.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('PWA Manifest, Offline Service Worker & Install Controller', () => {
  it('ships a valid standalone Web App Manifest and Service Worker in src/renderer', () => {
    const manifestPath = path.join(rootDir, 'src', 'renderer', 'manifest.webmanifest');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.name).toContain('RoburIndoorCycling');
    expect(manifest.short_name).toBe('RoburIndoorCycling');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#0b101b');
    expect(manifest.theme_color).toBe('#0b101b');
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '512x512')).toBe(true);

    const swPath = path.join(rootDir, 'src', 'renderer', 'sw.js');
    expect(fs.existsSync(swPath)).toBe(true);
    const swSource = fs.readFileSync(swPath, 'utf8');
    expect(swSource).toContain('robur-indoor-cycling-shell-');
    expect(swSource).toContain('/api/');

    const html = fs.readFileSync(
      path.join(rootDir, 'src', 'renderer', 'index.html'),
      'utf8'
    );
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('id="btn-install-pwa"');
    expect(html).toContain("manifest-src 'self'");
  });

  it('hides PWA install button in Electron or standalone installed PWA, and handles beforeinstallprompt in browser', async () => {
    // 1. Electron desktop environment -> never show PWA install button or register SW on file://
    const registerSw = vi.fn(async () => ({}));
    const electronWin = {
      location: { protocol: 'file:', hostname: '' },
      roburDesktop: { isWebPwa: undefined },
      addEventListener: vi.fn(),
      matchMedia: () => ({ matches: false }),
    };
    const electronCtrl = createPwaInstallController({
      win: electronWin,
      nav: { serviceWorker: { register: registerSw } },
    });
    expect(electronCtrl.getState().shouldShowInstallButton).toBe(false);
    await electronCtrl.registerServiceWorker();
    expect(registerSw).not.toHaveBeenCalled();

    // 2. Browser tab on HTTPS -> shows install button, registers SW, triggers deferred prompt
    const listeners = {};
    const states = [];
    const browserWin = {
      location: { protocol: 'https:', hostname: 'anderssjoeberg75.github.io' },
      roburDesktop: { isWebPwa: true, usesNativeBlePicker: true },
      addEventListener: (evt, cb) => {
        listeners[evt] = cb;
      },
      matchMedia: () => ({ matches: false }),
    };

    const browserCtrl = createPwaInstallController({
      win: browserWin,
      nav: { serviceWorker: { register: registerSw } },
      onStateChange: (st) => states.push(st),
    });

    expect(browserCtrl.getState().shouldShowInstallButton).toBe(true);
    await browserCtrl.registerServiceWorker();
    expect(registerSw).toHaveBeenCalledWith('./sw.js');

    // Before beforeinstallprompt fires -> manual_instructions fallback
    const manualOut = await browserCtrl.promptInstall();
    expect(manualOut.outcome).toBe('manual_instructions');

    // Fire beforeinstallprompt -> native browser install dialog
    const promptFn = vi.fn(async () => {});
    listeners.beforeinstallprompt({
      preventDefault: vi.fn(),
      prompt: promptFn,
      userChoice: Promise.resolve({ outcome: 'accepted' }),
    });
    expect(browserCtrl.getState().canPromptInstall).toBe(true);

    const acceptedOut = await browserCtrl.promptInstall();
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(acceptedOut.outcome).toBe('accepted');

    // appinstalled event hides button
    listeners.appinstalled();
    expect(browserCtrl.getState().shouldShowInstallButton).toBe(false);
  });

  it('skips custom Electron BLE picker modal when running in Web/PWA native Bluetooth mode', () => {
    expect(shouldUseCustomElectronBleModal({ usesNativeBlePicker: true })).toBe(false);
    expect(shouldUseCustomElectronBleModal({})).toBe(true);
  });
});
