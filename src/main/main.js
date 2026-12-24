import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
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
import { StravaClient } from '../core/strava-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Enable Windows 10/11 WinRT Web Bluetooth in Chromium/Electron
app.commandLine.appendSwitch('enable-web-bluetooth', 'true');
app.commandLine.appendSwitch('enable-experimental-web-platform-features', 'true');

let mainWindow = null;
let storage = null;
let pendingBleCallback = null;
let activeOauthServer = null;

const hasSingleInstanceLock = configureWindowsDesktopIdentity(app, () => mainWindow);

function createMainWindow() {
  const iconPath = path.join(__dirname, '..', 'renderer', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b101b',
    title: 'RoburTrainer — Fristående • Wahoo KICKR • Strava • RoburformaAI',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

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

  mainWindow.webContents.session.setBluetoothPairingHandler((_details, callback) => {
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

        await mainWindow.webContents.executeJavaScript(`
          document.querySelector('[data-view="cockpit"]').click();
          document.getElementById('btn-toggle-sim').click();
          document.getElementById('btn-start-pause').click();
        `);
        await new Promise((r) => setTimeout(r, 2300));
        const img2 = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(dir, 'robur_trainer_cockpit.png'), img2.toPNG());
      }
      if (rendererErrors.length > 0 || cardCount < 10) {
        app.exit(1);
        return;
      }
      app.quit();
    });
  }
}

function getPublicStravaStatus() {
  const st = storage.loadStravaAuth();
  return {
    connected: Boolean(st.refreshToken || st.accessToken),
    clientId: st.clientId || '',
    hasClientSecret: Boolean(st.clientSecret),
    athleteName: st.athleteName || '',
  };
}

function startStravaLoopbackOAuth({ clientId, clientSecret }) {
  if (activeOauthServer) {
    try {
      activeOauthServer.close();
    } catch {
      // ignore
    }
    activeOauthServer = null;
  }

  return new Promise((resolve, reject) => {
    const csrfState = crypto.randomBytes(16).toString('hex');
    const timeout = setTimeout(() => {
      if (activeOauthServer) {
        activeOauthServer.close();
        activeOauthServer = null;
      }
      reject(new Error('Tidsgränsen för Strava-inloggningen (3 min) löpte ut.'));
    }, 180000);

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/strava/callback') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        const code = reqUrl.searchParams.get('code');
        const returnedState = reqUrl.searchParams.get('state');

        if (errParam || !code || returnedState !== csrfState) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<html><body style="background:#0b101b;color:#fca5a5;font-family:Segoe UI,sans-serif;padding:3rem;text-align:center;"><h2>Strava-kopplingen avbröts</h2><p>Du kan stänga den här fliken och försöka igen i RoburTrainer.</p></body></html>'
          );
          clearTimeout(timeout);
          server.close();
          activeOauthServer = null;
          reject(new Error('Strava-auktoriseringen avbröts eller nekades.'));
          return;
        }

        const tokens = await StravaClient.exchangeCode({
          clientId,
          clientSecret,
          code,
        });

        storage.saveStravaAuth({
          clientId,
          clientSecret,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          athleteName: tokens.athleteName,
        });

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<html><body style="background:#0b101b;color:#f8fafc;font-family:Segoe UI,sans-serif;padding:3rem;text-align:center;"><h2 style="color:#10b981;">✓ Strava är nu kopplat till RoburTrainer!</h2><p>Inloggad som <strong>${tokens.athleteName}</strong>. Du kan stänga den här webbläsarfliken.</p></body></html>`
        );

        clearTimeout(timeout);
        server.close();
        activeOauthServer = null;

        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
        }

        resolve(getPublicStravaStatus());
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Fel vid Strava-koppling: ${err.message}`);
        clearTimeout(timeout);
        server.close();
        activeOauthServer = null;
        reject(err);
      }
    });

    activeOauthServer = server;
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const redirectUri = `http://127.0.0.1:${addr.port}/strava/callback`;
      const authUrl = StravaClient.buildAuthorizeUrl({
        clientId,
        redirectUri,
        state: csrfState,
      });
      shell.openExternal(authUrl);
    });
  });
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
      apiKey: undefined,
      hasApiKey: Boolean(s.apiKey),
      maskedApiKey: s.apiKey
        ? `${s.apiKey.slice(0, 8)}••••••••${s.apiKey.slice(-4)}`
        : '',
    };
  });

  ipcMain.handle('settings:save', (_evt, partial) => {
    const next = { ...partial };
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

  /* ---------- RoburformaAI Optional Integration ---------- */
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

  /* ---------- Strava OAuth2 & 1 Hz TCX Upload Integration ---------- */
  ipcMain.handle('strava:status', () => getPublicStravaStatus());

  ipcMain.handle('strava:connect-oauth', async (_evt, { clientId, clientSecret }) => {
    const existing = storage.loadStravaAuth();
    const cid = String(clientId || existing.clientId || '').trim();
    const csec = String(clientSecret || existing.clientSecret || '').trim();
    if (!cid || !csec) {
      throw new Error('Ange både Strava Client ID och Client Secret först.');
    }
    storage.saveStravaAuth({ clientId: cid, clientSecret: csec });
    return startStravaLoopbackOAuth({ clientId: cid, clientSecret: csec });
  });

  ipcMain.handle(
    'strava:save-tokens',
    async (_evt, { clientId, clientSecret, refreshToken }) => {
      const existing = storage.loadStravaAuth();
      const cid = String(clientId || existing.clientId || '').trim();
      const csec = String(clientSecret || existing.clientSecret || '').trim();
      const rtok = String(refreshToken || existing.refreshToken || '').trim();
      if (!cid || !csec || !rtok) {
        throw new Error('Client ID, Client Secret och Refresh Token krävs.');
      }
      const client = new StravaClient({
        clientId: cid,
        clientSecret: csec,
        refreshToken: rtok,
        expiresAt: 0,
      });
      await client.ensureValidAccessToken();
      storage.saveStravaAuth({
        clientId: cid,
        clientSecret: csec,
        accessToken: client.accessToken,
        refreshToken: client.refreshToken,
        expiresAt: client.expiresAt,
        athleteName: existing.athleteName || 'Strava-konto',
      });
      return getPublicStravaStatus();
    }
  );

  ipcMain.handle('strava:disconnect', () => {
    storage.clearStravaAuth();
    return getPublicStravaStatus();
  });

  ipcMain.handle('strava:upload-tcx', async (_evt, payload) => {
    const auth = storage.loadStravaAuth();
    const client = new StravaClient({
      clientId: auth.clientId,
      clientSecret: auth.clientSecret,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      expiresAt: auth.expiresAt,
      onTokensRefreshed: (next) => storage.saveStravaAuth(next),
    });
    return client.uploadTcxActivity(payload);
  });

  /* ---------- Standalone Custom Workouts & History ---------- */
  ipcMain.handle('workouts:list-custom', () => storage.loadCustomWorkouts());
  ipcMain.handle('workouts:save-custom', (_evt, workout) =>
    storage.saveCustomWorkout(workout)
  );
  ipcMain.handle('workouts:delete-custom', (_evt, workoutId) =>
    storage.deleteCustomWorkout(workoutId)
  );

  ipcMain.handle('history:list', () => storage.loadRideHistory());
  ipcMain.handle('history:append', (_evt, entry) => storage.appendRideHistory(entry));

  ipcMain.handle('file:import-zwo', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Importera Zwift / Strukturerat .zwo-pass',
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
