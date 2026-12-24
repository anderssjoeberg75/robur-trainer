import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  safeStorage,
  dialog,
  shell,
} from 'electron';
import { AppStorage } from './storage.js';
import { configureWindowsDesktopIdentity } from './windows-desktop.js';
import { RoburFormaClient } from '../core/robur-api-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Enable Windows 10/11 WinRT Web Bluetooth in Chromium/Electron
app.commandLine.appendSwitch('enable-web-bluetooth', 'true');
app.commandLine.appendSwitch('enable-experimental-web-platform-features', 'true');

let mainWindow = null;
let storage = null;
let pendingBleCallback = null;

const hasSingleInstanceLock = configureWindowsDesktopIdentity(app, () => mainWindow);

function createMainWindow() {
  const iconPath = path.join(__dirname, '..', 'renderer', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b101b',
    title: 'RoburTrainer — Wahoo KICKR & RoburformaAI',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Handle Web Bluetooth device discovery & selection in custom desktop modal
  mainWindow.webContents.on(
    'select-bluetooth-device',
    (event, deviceList, callback) => {
      event.preventDefault();
      pendingBleCallback = callback;
      const cleanDevices = (deviceList || []).map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName || `Okänd BLE-enhet (${d.deviceId.slice(0, 8)})`,
      }));
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ble:devices-updated', cleanDevices);
      }
    }
  );

  mainWindow.webContents.session.setBluetoothPairingHandler((details, callback) => {
    callback({ confirmed: true });
  });

  const htmlPath = path.join(__dirname, '..', 'renderer', 'index.html');
  mainWindow.loadFile(htmlPath);

  if (process.argv.includes('--smoke-test')) {
    const rendererErrors = [];
    mainWindow.webContents.on('console-message', (_e, level, message) => {
      if (level >= 3) rendererErrors.push(message);
    });
    mainWindow.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 800));
      const cardCount = await mainWindow.webContents.executeJavaScript(
        'document.querySelectorAll(".workout-card").length'
      );
      const shotArg = process.argv.find((a) => a.startsWith('--screenshot-dir='));
      if (shotArg) {
        const dir = shotArg.slice('--screenshot-dir='.length);
        const img1 = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(dir, 'robur_trainer_library.png'), img1.toPNG());

        // Switch to cockpit and simulate a few seconds of riding for screenshot
        await mainWindow.webContents.executeJavaScript(`
          document.querySelector('[data-view="cockpit"]').click();
          document.getElementById('btn-toggle-sim').click();
          document.getElementById('btn-start-pause').click();
        `);
        await new Promise((r) => setTimeout(r, 2300));
        const img2 = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(dir, 'robur_trainer_cockpit.png'), img2.toPNG());
      }
      if (rendererErrors.length > 0 || cardCount < 4) {
        app.exit(1);
        return;
      }
      app.quit();
    });
  }
}

function registerIpcHandlers() {
  ipcMain.handle('ble:select-device', (_evt, deviceId) => {
    if (pendingBleCallback) {
      const cb = pendingBleCallback;
      pendingBleCallback = null;
      cb(deviceId || '');
    }
    return { ok: true };
  });

  ipcMain.handle('ble:cancel-selection', () => {
    if (pendingBleCallback) {
      const cb = pendingBleCallback;
      pendingBleCallback = null;
      cb('');
    }
    return { ok: true };
  });

  ipcMain.handle('settings:load', () => {
    const s = storage.loadSettings();
    return {
      ...s,
      hasApiKey: Boolean(s.apiKey),
      maskedApiKey: s.apiKey
        ? `${s.apiKey.slice(0, 8)}••••••••${s.apiKey.slice(-4)}`
        : '',
    };
  });

  ipcMain.handle('settings:save', (_evt, partial) => {
    const next = { ...partial };
    // Only overwrite apiKey if explicitly provided as non-empty or clearApiKey=true
    if (partial.clearApiKey) {
      next.apiKey = '';
      delete next.clearApiKey;
    } else if (typeof partial.apiKey !== 'string' || partial.apiKey.trim() === '') {
      delete next.apiKey;
    }
    const saved = storage.saveSettings(next);
    return {
      ...saved,
      apiKey: undefined,
      hasApiKey: Boolean(saved.apiKey),
      maskedApiKey: saved.apiKey
        ? `${saved.apiKey.slice(0, 8)}••••••••${saved.apiKey.slice(-4)}`
        : '',
    };
  });

  ipcMain.handle('robur:check-status', async (_evt, maybeNewKey) => {
    const s = storage.loadSettings();
    const key = (maybeNewKey && maybeNewKey.trim()) || s.apiKey;
    const client = new RoburFormaClient({ apiKey: key, baseUrl: s.baseUrl });
    const status = await client.checkStatus();
    if (maybeNewKey && maybeNewKey.trim()) {
      storage.saveSettings({ apiKey: maybeNewKey.trim() });
    }
    return status;
  });

  ipcMain.handle('robur:sync-all', async (_evt, { days = 14 } = {}) => {
    const s = storage.loadSettings();
    const client = new RoburFormaClient({ apiKey: s.apiKey, baseUrl: s.baseUrl });
    const bundle = await client.syncAthleteAndWorkouts({
      days,
      fallbackFtp: s.ftpWatts,
    });
    storage.saveSettings({
      ftpWatts: bundle.athlete.ftpWatts,
      weightKg: bundle.athlete.weightKg,
      maxHr: bundle.athlete.maxHr,
      restingHr: bundle.athlete.restingHr,
    });
    return bundle;
  });

  ipcMain.handle('robur:upload-workout', async (_evt, payload) => {
    const s = storage.loadSettings();
    const client = new RoburFormaClient({ apiKey: s.apiKey, baseUrl: s.baseUrl });
    return client.uploadCompletedWorkout(payload);
  });

  ipcMain.handle('history:list', () => storage.loadRideHistory());

  ipcMain.handle('history:append', (_evt, entry) => storage.appendRideHistory(entry));

  ipcMain.handle('file:import-zwo', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Importera Zwift / RoburformaAI .zwo-pass',
      filters: [{ name: 'Workout (.zwo, .xml)', extensions: ['zwo', 'xml'] }],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    return {
      fileName: path.basename(filePath),
      content: fs.readFileSync(filePath, 'utf8'),
    };
  });

  ipcMain.handle('file:save-tcx', async (_evt, { defaultFileName, tcxXml }) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Spara pass som .TCX (1 Hz Watt + Puls)',
      defaultPath: defaultFileName || 'robur-ride.tcx',
      filters: [{ name: 'Training Center XML (.tcx)', extensions: ['tcx'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    fs.writeFileSync(result.filePath, tcxXml, 'utf8');
    return { saved: true, filePath: result.filePath };
  });

  ipcMain.handle('shell:open-external', async (_evt, url) => {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });
}

if (hasSingleInstanceLock) {
  app.whenReady().then(() => {
    storage = new AppStorage({
      baseDir: path.join(app.getPath('userData'), 'robur-trainer-data'),
      cipher: safeStorage,
    });
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
