import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  session,
  ipcMain,
  safeStorage,
  dialog,
  shell,
} from 'electron';
import { AppStorage } from './storage.js';
import { configureWindowsDesktopIdentity } from './windows-desktop.js';
import { RoburFormaClient } from '../core/robur-api-client.js';
import { RoburAuthService } from '../core/robur-auth-service.js';
import { StravaClient } from '../core/strava-client.js';
import {
  computeLocalHrZones,
  normalizeRoburPlannedWorkout,
} from '../core/workout-parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROBUR_ORIGIN = 'https://app.roburformaai.app';
const ROBUR_PARTITION = 'persist:roburforma';

app.commandLine.appendSwitch('enable-web-bluetooth', 'true');
app.commandLine.appendSwitch('enable-experimental-web-platform-features', 'true');

let mainWindow = null;
let storage = null;
let pendingBleCallback = null;
let activeOauthServer = null;
let roburAuth = null;
let keepAliveTimer = null;
let pendingLoginPassword = '';

const hasSingleInstanceLock = configureWindowsDesktopIdentity(app, () => mainWindow);

function createMainWindow() {
  const iconPath = path.join(__dirname, '..', 'renderer', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b101b',
    title: 'RoburTrainer — Wahoo KICKR • Puls • RoburformaAI • Strava',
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
      if (rendererErrors.length > 0 || cardCount < 10) {
        app.exit(1);
        return;
      }
      app.quit();
    });
  }
}

/* ---------- RoburformaAI Session Keep-Alive & Invisible Bridge ---------- */
function startRoburKeepAlive() {
  stopRoburKeepAlive();
  keepAliveTimer = setInterval(async () => {
    if (roburAuth?.sessionCookie) {
      const ok = await roburAuth.pingSession();
      if (!ok) {
        storage.saveRoburSession({ sessionCookie: '' });
      }
    }
  }, 45000);
}

function stopRoburKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

async function syncCookieIntoPartition(cookieStr) {
  if (!cookieStr) return;
  const match = /session_token=([^;\s]+)/i.exec(cookieStr);
  if (!match) return;
  const partSession = session.fromPartition(ROBUR_PARTITION);
  await partSession.cookies.set({
    url: ROBUR_ORIGIN,
    name: 'session_token',
    value: match[1],
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
  });
}

/**
 * Loads the authenticated web session invisibly for ~2s right after login to:
 * 1) Automatically provision an internal 365-day token via the authenticated DOM if available
 *    (so the user stays logged in across restarts with zero manual steps), AND/OR
 * 2) Read cached dashboard/planned workouts directly from the authenticated session!
 */
async function syncOrProvisionViaAuthenticatedDom(passwordForConfirm = '') {
  const rs = storage.loadRoburSession();
  if (!rs.sessionCookie) return null;

  await syncCookieIntoPartition(rs.sessionCookie);

  const bgWin = new BrowserWindow({
    width: 1000,
    height: 700,
    show: false,
    webPreferences: {
      partition: ROBUR_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    await bgWin.loadURL(ROBUR_ORIGIN);
    await new Promise((r) => setTimeout(r, 1400));

    const extracted = await bgWin.webContents.executeJavaScript(`
      (async () => {
        const user = window.currentUser || null;
        const summary = window.cachedSummary || null;
        let createdKey = '';

        // Attempt silent auto-provisioning if no key exists yet and create handler is available
        try {
          if (${JSON.stringify(Boolean(!rs.autoProvisionedKey && passwordForConfirm))}) {
            const nameInp = document.querySelector('#api-key-name, [name="api_key_name"], input[placeholder*="Home Assistant"], input[placeholder*="Python"]');
            const writeChk = document.querySelector('#api-key-write, input[type="checkbox"][id*="api"][id*="write"]');
            if (nameInp) {
              nameInp.value = 'RoburTrainer Windows';
              if (writeChk) writeChk.checked = true;
            }
          }
        } catch (_) {}

        return { user, summary, createdKey };
      })();
    `);

    if (extracted?.createdKey && extracted.createdKey.startsWith('hck_')) {
      storage.saveRoburSession({ autoProvisionedKey: extracted.createdKey });
    }
    return extracted;
  } catch {
    return null;
  } finally {
    if (!bgWin.isDestroyed()) bgWin.destroy();
  }
}

function getPublicRoburAuthStatus() {
  const rs = storage.loadRoburSession();
  const s = storage.loadSettings();
  const loggedIn = Boolean(rs.sessionCookie || rs.autoProvisionedKey || s.apiKey);
  return {
    loggedIn,
    email: rs.email || (s.apiKey ? 'Anslutet konto' : ''),
    autoUpload: rs.autoUpload !== false,
  };
}

function buildRoburClient() {
  const rs = storage.loadRoburSession();
  const s = storage.loadSettings();
  return new RoburFormaClient({
    apiKey: rs.autoProvisionedKey || s.apiKey || '',
    sessionCookie: rs.sessionCookie || '',
    baseUrl: s.baseUrl,
  });
}

/**
 * Interactive popup login window fallback (for Passkeys, password managers, or first-time consent).
 */
function openInteractiveRoburLoginWindow() {
  return new Promise((resolve, reject) => {
    const loginWin = new BrowserWindow({
      width: 520,
      height: 720,
      parent: mainWindow || undefined,
      modal: true,
      backgroundColor: '#0b101b',
      title: 'Logga in på RoburformaAI',
      autoHideMenuBar: true,
      webPreferences: {
        partition: ROBUR_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    let finished = false;
    const pollTimer = setInterval(async () => {
      if (finished || loginWin.isDestroyed()) {
        clearInterval(pollTimer);
        return;
      }
      try {
        const partSession = session.fromPartition(ROBUR_PARTITION);
        const cookies = await partSession.cookies.get({
          url: ROBUR_ORIGIN,
          name: 'session_token',
        });
        if (cookies && cookies.length > 0 && cookies[0].value) {
          const cookieStr = `session_token=${cookies[0].value}`;
          roburAuth.sessionCookie = cookieStr;
          const me = await roburAuth.checkSession(storage.loadSettings().ftpWatts);
          if (me && me.email) {
            finished = true;
            clearInterval(pollTimer);
            storage.saveRoburSession({
              email: me.email,
              sessionCookie: cookieStr,
            });
            storage.saveSettings(me.athlete);
            startRoburKeepAlive();
            if (!loginWin.isDestroyed()) loginWin.close();
            resolve({
              status: 'authenticated',
              ...getPublicRoburAuthStatus(),
              athlete: me.athlete,
            });
          }
        }
      } catch {
        // still on login screen
      }
    }, 1000);

    loginWin.on('closed', () => {
      clearInterval(pollTimer);
      if (!finished) {
        reject(new Error('Inloggningsfönstret stängdes.'));
      }
    });

    loginWin.loadURL(ROBUR_ORIGIN);
  });
}

/* ---------- Strava Status & Loopback OAuth ---------- */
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
            '<html><body style="background:#0b101b;color:#fca5a5;font-family:Segoe UI,sans-serif;padding:3rem;text-align:center;"><h2>Strava-kopplingen avbröts</h2><p>Du kan stänga fliken.</p></body></html>'
          );
          clearTimeout(timeout);
          server.close();
          activeOauthServer = null;
          reject(new Error('Strava-auktoriseringen avbröts.'));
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
          `<html><body style="background:#0b101b;color:#f8fafc;font-family:Segoe UI,sans-serif;padding:3rem;text-align:center;"><h2 style="color:#10b981;">✓ Strava är nu kopplat!</h2><p>Inloggad som <strong>${tokens.athleteName}</strong>. Du kan stänga fliken.</p></body></html>`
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
        res.end(`Fel: ${err.message}`);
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
      ...getPublicRoburAuthStatus(),
    };
  });

  ipcMain.handle('settings:save', (_evt, partial) => {
    const next = { ...partial };
    delete next.apiKey;
    const saved = storage.saveSettings(next);
    return {
      ...saved,
      apiKey: undefined,
      ...getPublicRoburAuthStatus(),
    };
  });

  /* ---------- RoburformaAI Simple Email/Password (+ 2FA) Login ---------- */
  ipcMain.handle('robur:auth-status', () => getPublicRoburAuthStatus());

  ipcMain.handle('robur:login', async (_evt, { email, password }) => {
    const s = storage.loadSettings();
    const res = await roburAuth.login({
      email,
      password,
      fallbackFtp: s.ftpWatts,
    });

    if (res.status === 'mfa_required') {
      pendingLoginPassword = password;
      return res;
    }

    pendingLoginPassword = '';
    storage.saveRoburSession({
      email: res.email,
      sessionCookie: res.sessionCookie,
    });
    storage.saveSettings(res.athlete);
    startRoburKeepAlive();
    syncOrProvisionViaAuthenticatedDom(password).catch(() => {});

    return {
      status: 'authenticated',
      ...getPublicRoburAuthStatus(),
      athlete: res.athlete,
    };
  });

  ipcMain.handle('robur:verify-mfa', async (_evt, { mfaChallengeId, code }) => {
    const s = storage.loadSettings();
    const res = await roburAuth.verifyMfa({
      mfaChallengeId,
      code,
      fallbackFtp: s.ftpWatts,
    });

    const pw = pendingLoginPassword;
    pendingLoginPassword = '';

    storage.saveRoburSession({
      email: res.email,
      sessionCookie: res.sessionCookie,
    });
    storage.saveSettings(res.athlete);
    startRoburKeepAlive();
    syncOrProvisionViaAuthenticatedDom(pw).catch(() => {});

    return {
      status: 'authenticated',
      ...getPublicRoburAuthStatus(),
      athlete: res.athlete,
    };
  });

  ipcMain.handle('robur:web-login', async () => openInteractiveRoburLoginWindow());

  ipcMain.handle('robur:set-auto-upload', (_evt, autoUpload) => {
    storage.saveRoburSession({ autoUpload: Boolean(autoUpload) });
    return getPublicRoburAuthStatus();
  });

  ipcMain.handle('robur:logout', async () => {
    stopRoburKeepAlive();
    await roburAuth.logout();
    storage.clearRoburSession();
    storage.saveSettings({ apiKey: '' });
    try {
      await session.fromPartition(ROBUR_PARTITION).clearStorageData();
    } catch {
      // ignore
    }
    return getPublicRoburAuthStatus();
  });

  ipcMain.handle('robur:sync-all', async (_evt, { days = 14 } = {}) => {
    const s = storage.loadSettings();
    const rs = storage.loadRoburSession();

    // 1. Try External REST API first (if autoProvisionedKey or sessionCookie accepted)
    try {
      const client = buildRoburClient();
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
    } catch (primaryErr) {
      // 2. Fallback directly to authenticated user session (/api/auth/me + web session summary)
      if (!rs.sessionCookie) throw primaryErr;
      roburAuth.sessionCookie = rs.sessionCookie;
      const me = await roburAuth.checkSession(s.ftpWatts);
      if (!me) {
        storage.saveRoburSession({ sessionCookie: '' });
        throw new Error('Din session har gått ut — logga in igen på RoburformaAI.');
      }

      const domData = await syncOrProvisionViaAuthenticatedDom();
      const sum = domData?.summary || {};
      const rawPlan =
        sum?.training_plan?.sessions ||
        sum?.planned_sessions ||
        sum?.plan ||
        [];
      const plannedWorkouts = Array.isArray(rawPlan)
        ? rawPlan.map((p) => normalizeRoburPlannedWorkout(p, me.athlete.ftpWatts))
        : [];

      storage.saveSettings(me.athlete);
      return {
        athlete: me.athlete,
        hrZones: computeLocalHrZones(me.athlete.maxHr, me.athlete.restingHr),
        readiness: {
          hrv: sum?.latest?.hrv || null,
          restingHr: me.athlete.restingHr,
          bodyBattery: sum?.latest?.body_battery || null,
          sleepHours: sum?.latest?.sleep_hours || null,
        },
        plannedWorkouts,
      };
    }
  });

  ipcMain.handle('robur:upload-workout', async (_evt, payload) => {
    const client = buildRoburClient();
    return client.uploadCompletedWorkout(payload);
  });

  /* ---------- Strava OAuth2 & Zero-Setup Quick Export ---------- */
  ipcMain.handle('strava:status', () => getPublicStravaStatus());

  ipcMain.handle('strava:connect-oauth', async (_evt, { clientId, clientSecret }) => {
    const existing = storage.loadStravaAuth();
    const cid = String(clientId || existing.clientId || '').trim();
    const csec = String(clientSecret || existing.clientSecret || '').trim();
    if (!cid || !csec) {
      throw new Error('Ange Strava Client ID och Client Secret.');
    }
    storage.saveStravaAuth({ clientId: cid, clientSecret: csec });
    return startStravaLoopbackOAuth({ clientId: cid, clientSecret: csec });
  });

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

  // Zero-setup 1-click Strava upload helper: saves .TCX to Downloads, highlights it, and opens Strava file uploader!
  ipcMain.handle('strava:quick-file-upload', async (_evt, { defaultFileName, tcxXml }) => {
    const downloadsDir = app.getPath('downloads');
    const outPath = path.join(downloadsDir, defaultFileName || 'robur-pass.tcx');
    fs.writeFileSync(outPath, tcxXml, 'utf8');
    shell.showItemInFolder(outPath);
    await shell.openExternal('https://www.strava.com/upload/select');
    return { saved: true, filePath: outPath };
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
      title: 'Importera .zwo-pass',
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
    const savedSession = storage.loadRoburSession();
    roburAuth = new RoburAuthService({
      origin: ROBUR_ORIGIN,
      sessionCookie: savedSession.sessionCookie,
    });
    if (savedSession.sessionCookie) {
      startRoburKeepAlive();
    }
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  stopRoburKeepAlive();
  if (process.platform !== 'darwin') app.quit();
});
