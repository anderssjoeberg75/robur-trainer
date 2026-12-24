import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  Menu,
  powerSaveBlocker,
  session,
  ipcMain,
  safeStorage,
  dialog,
  shell,
} from 'electron';
import { AppStorage } from './storage.js';
import {
  assertTrustedIpcSender,
  sanitizeSettingsPatch,
  safeBaseUrl,
  isSafeExternalUrl,
  assertMaxFileBytes,
} from './ipc-security.js';
import { configureWindowsDesktopIdentity } from './windows-desktop.js';
import { RoburFormaClient } from '../core/robur-api-client.js';
import { RoburAuthService } from '../core/robur-auth-service.js';
import {
  STRAVA_PARTITION,
  StravaWebSessionService,
} from './strava-web-session.js';
import {
  computeLocalHrZones,
  normalizeRoburPlannedWorkout,
} from '../core/workout-parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HTML_PATH = path.join(__dirname, '..', 'renderer', 'index.html');
const APP_URL = pathToFileURL(HTML_PATH).href;
const ROBUR_ORIGIN = 'https://app.roburformaai.app';
const ROBUR_PARTITION = 'persist:roburforma';
const MAX_ZWO_FILE_BYTES = 1_048_576; // 1 MB (#8)

app.commandLine.appendSwitch('enable-web-bluetooth', 'true');

let mainWindow = null;
let storage = null;
let pendingBleCallback = null;
let roburAuth = null;
let stravaSession = null;
let keepAliveTimer = null;
let pendingLoginPassword = '';
let isRideActive = false;
let isClosingConfirmed = false;
let powerBlockerId = null;

const hasSingleInstanceLock = configureWindowsDesktopIdentity(app, () => mainWindow);

function setPowerSaveActive(active) {
  if (active) {
    if (powerBlockerId == null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    }
  } else if (powerBlockerId != null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  }
}

function createMainWindow() {
  if (app.isPackaged) {
    // Prevent accidental Ctrl+R / F5 reloads during active workouts (#12)
    Menu.setApplicationMenu(null);
  }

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
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  // Block untrusted navigations, popups, and web permission prompts (#2)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const cleanTarget = String(targetUrl || '').split(/[?#]/)[0];
    if (cleanTarget.toLowerCase() !== APP_URL.toLowerCase()) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false);
    }
  );

  mainWindow.webContents.on(
    'select-bluetooth-device',
    (event, deviceList, callback) => {
      event.preventDefault();
      pendingBleCallback = callback;
      const cleanDevices = (deviceList || []).map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName || `Okänd BLE-enhet (${String(d.deviceId || '').slice(0, 8)})`,
      }));
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ble:devices-updated', cleanDevices);
      }
    }
  );

  // Explicit user confirmation for Bluetooth pairing requests (#2)
  mainWindow.webContents.session.setBluetoothPairingHandler(async (details, callback) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      callback({ confirmed: false });
      return;
    }
    if (details.pairingKind === 'confirm' || details.pairingKind === 'confirmPin') {
      const pinNote = details.pin ? `\nPIN-kod: ${details.pin}` : '';
      const res = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Parkoppla', 'Avbryt'],
        defaultId: 0,
        cancelId: 1,
        title: 'Bluetooth-parkoppling',
        message: `Vill du parkoppla Bluetooth-enheten (${details.deviceId || 'sensor'})?${pinNote}`,
      });
      callback({ confirmed: res.response === 0 });
      return;
    }
    callback({ confirmed: false });
  });

  // Protect active workout against accidental window close (#12)
  mainWindow.on('close', (event) => {
    if (
      isRideActive &&
      !isClosingConfirmed &&
      !process.argv.includes('--smoke-test')
    ) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: ['Stanna kvar i passet', 'Avsluta ändå'],
        defaultId: 0,
        cancelId: 0,
        title: 'Pågående träningspass',
        message:
          'Du har ett pågående träningspass som inte är avslutat och sparat. Vill du verkligen stänga RoburTrainer?',
      });
      if (choice === 0) {
        event.preventDefault();
        return;
      }
      isClosingConfirmed = true;
    }
    setPowerSaveActive(false);
  });

  mainWindow.loadFile(HTML_PATH);

  if (process.argv.includes('--smoke-test')) {
    const rendererErrors = [];
    mainWindow.webContents.on('console-message', (...args) => {
      const first = args[0];
      if (first && typeof first === 'object' && 'level' in first && 'message' in first) {
        if (first.level === 'error' || Number(first.level) >= 3) {
          rendererErrors.push(String(first.message));
        }
      } else if (typeof args[1] === 'number' && args[1] >= 3) {
        rendererErrors.push(String(args[2] || ''));
      }
    });
    mainWindow.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 800));
      const cardCount = await mainWindow.webContents.executeJavaScript(
        'document.querySelectorAll(".workout-card").length'
      );
      if (rendererErrors.length > 0 || cardCount < 10) {
        console.error('Smoke test failed:', { rendererErrors, cardCount });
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
      sandbox: true,
    },
  });
  bgWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  try {
    await bgWin.loadURL(ROBUR_ORIGIN);
    await new Promise((r) => setTimeout(r, 1400));

    const extracted = await bgWin.webContents.executeJavaScript(`
      (async () => {
        const user = window.currentUser || null;
        const summary = window.cachedSummary || null;
        let createdKey = '';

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
    baseUrl: safeBaseUrl(s.baseUrl),
  });
}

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
        sandbox: true,
      },
    });
    loginWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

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
          const currentSettings = storage.loadSettings();
          const me = await roburAuth.checkSession(currentSettings.ftpWatts, currentSettings);
          if (me && me.email) {
            finished = true;
            clearInterval(pollTimer);
            storage.saveRoburSession({
              email: me.email,
              sessionCookie: cookieStr,
            });
            storage.saveSettings(sanitizeSettingsPatch(me.athlete, currentSettings));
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

/* ---------- Strava Direct Web Login & Session Window Factory ---------- */
function createStravaBrowserWindow({ show = true, width = 520, height = 740, title = 'Strava' } = {}) {
  const win = new BrowserWindow({
    width,
    height,
    show,
    parent: show && mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: Boolean(show && mainWindow),
    backgroundColor: '#0b101b',
    title,
    autoHideMenuBar: true,
    webPreferences: {
      partition: STRAVA_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return win;
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (evt, ...args) => {
    assertTrustedIpcSender(evt, APP_URL);
    return handler(evt, ...args);
  });
}

function registerIpcHandlers() {
  handleTrusted('ble:select-device', (_evt, deviceId) => {
    if (pendingBleCallback) {
      const cb = pendingBleCallback;
      pendingBleCallback = null;
      cb(typeof deviceId === 'string' ? deviceId : '');
    }
    return { ok: true };
  });

  handleTrusted('ble:cancel-selection', () => {
    if (pendingBleCallback) {
      const cb = pendingBleCallback;
      pendingBleCallback = null;
      cb('');
    }
    return { ok: true };
  });

  handleTrusted('settings:load', () => {
    const s = storage.loadSettings();
    return {
      ...s,
      baseUrl: safeBaseUrl(s.baseUrl),
      apiKey: undefined,
      ...getPublicRoburAuthStatus(),
    };
  });

  handleTrusted('settings:save', (_evt, partial) => {
    const current = storage.loadSettings();
    const cleanPatch = sanitizeSettingsPatch(partial, current);
    delete cleanPatch.apiKey;
    delete cleanPatch.clearApiKey;
    const saved = storage.saveSettings(cleanPatch);
    return {
      ...saved,
      baseUrl: safeBaseUrl(saved.baseUrl),
      apiKey: undefined,
      ...getPublicRoburAuthStatus(),
    };
  });

  /* ---------- Active Ride Guard, Sleep Blocker & Checkpoints (#12, #28) ---------- */
  handleTrusted('ride:set-active', (_evt, active) => {
    isRideActive = Boolean(active);
    if (!isRideActive) isClosingConfirmed = false;
    setPowerSaveActive(isRideActive);
    return { active: isRideActive };
  });

  handleTrusted('ride:save-checkpoint', (_evt, checkpoint) => {
    if (checkpoint && typeof checkpoint === 'object') {
      storage.saveActiveRideCheckpoint(checkpoint);
    }
    return { ok: true };
  });

  handleTrusted('ride:load-checkpoint', () => storage.loadActiveRideCheckpoint());

  handleTrusted('ride:clear-checkpoint', () => {
    storage.clearActiveRideCheckpoint();
    return { ok: true };
  });

  /* ---------- RoburformaAI Simple Email/Password (+ 2FA) Login ---------- */
  handleTrusted('robur:auth-status', () => getPublicRoburAuthStatus());

  handleTrusted('robur:login', async (_evt, { email, password } = {}) => {
    const s = storage.loadSettings();
    const res = await roburAuth.login({
      email,
      password,
      fallbackFtp: s.ftpWatts,
      fallbackProfile: s,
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
    storage.saveSettings(sanitizeSettingsPatch(res.athlete, s));
    startRoburKeepAlive();
    syncOrProvisionViaAuthenticatedDom(password).catch(() => {});

    return {
      status: 'authenticated',
      ...getPublicRoburAuthStatus(),
      athlete: res.athlete,
    };
  });

  handleTrusted('robur:verify-mfa', async (_evt, { mfaChallengeId, code } = {}) => {
    const s = storage.loadSettings();
    const res = await roburAuth.verifyMfa({
      mfaChallengeId,
      code,
      fallbackFtp: s.ftpWatts,
      fallbackProfile: s,
    });

    const pw = pendingLoginPassword;
    pendingLoginPassword = '';

    storage.saveRoburSession({
      email: res.email,
      sessionCookie: res.sessionCookie,
    });
    storage.saveSettings(sanitizeSettingsPatch(res.athlete, s));
    startRoburKeepAlive();
    syncOrProvisionViaAuthenticatedDom(pw).catch(() => {});

    return {
      status: 'authenticated',
      ...getPublicRoburAuthStatus(),
      athlete: res.athlete,
    };
  });

  handleTrusted('robur:web-login', async () => openInteractiveRoburLoginWindow());

  handleTrusted('robur:set-auto-upload', (_evt, autoUpload) => {
    storage.saveRoburSession({ autoUpload: Boolean(autoUpload) });
    return getPublicRoburAuthStatus();
  });

  handleTrusted('robur:logout', async () => {
    stopRoburKeepAlive();
    await roburAuth.logout();
    storage.clearRoburSession();
    storage.saveSettings({ clearApiKey: true });
    try {
      await session.fromPartition(ROBUR_PARTITION).clearStorageData();
    } catch {
      // ignore
    }
    return getPublicRoburAuthStatus();
  });

  handleTrusted('robur:sync-all', async (_evt, { days = 14 } = {}) => {
    const s = storage.loadSettings();
    const rs = storage.loadRoburSession();

    // 1. Try External REST API first (if autoProvisionedKey or sessionCookie accepted)
    try {
      const client = buildRoburClient();
      const bundle = await client.syncAthleteAndWorkouts({
        days,
        fallbackFtp: s.ftpWatts,
        fallbackProfile: s,
      });
      storage.saveSettings(
        sanitizeSettingsPatch(
          {
            ftpWatts: bundle.athlete.ftpWatts,
            weightKg: bundle.athlete.weightKg,
            maxHr: bundle.athlete.maxHr,
            restingHr: bundle.athlete.restingHr,
          },
          s
        )
      );
      return bundle;
    } catch (primaryErr) {
      // Only fall back to DOM session extraction when no external API key was used or auth differs
      if (!rs.sessionCookie) throw primaryErr;
      roburAuth.sessionCookie = rs.sessionCookie;
      const me = await roburAuth.checkSession(s.ftpWatts, s);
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
        ? rawPlan
            .filter((p) => {
              const kind = String(p?.sport || p?.activity_type || p?.type || '').toLowerCase();
              return !/run|löp|jogg|swim|sim|strength|styrk|gym|yoga/.test(kind);
            })
            .map((p) => normalizeRoburPlannedWorkout(p, me.athlete.ftpWatts))
        : [];

      storage.saveSettings(sanitizeSettingsPatch(me.athlete, s));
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

  handleTrusted('robur:upload-workout', async (_evt, payload) => {
    const client = buildRoburClient();
    return client.uploadCompletedWorkout(payload);
  });

  /* ---------- Strava Direct Login & Auto-Upload (Zero Client ID / Secret!) ---------- */
  handleTrusted('strava:status', () => stravaSession.getStatus());

  handleTrusted('strava:login', async () => stravaSession.openInteractiveLogin());

  handleTrusted('strava:disconnect', async () => {
    storage.clearStravaAuth();
    return stravaSession.logout(async () => {
      try {
        await session.fromPartition(STRAVA_PARTITION).clearStorageData();
      } catch {
        // ignore
      }
    });
  });

  handleTrusted('strava:upload-tcx', async (_evt, payload) =>
    stravaSession.uploadTcxActivity(payload)
  );

  handleTrusted('strava:quick-file-upload', async (_evt, { defaultFileName, tcxXml } = {}) => {
    const safeName = path.basename(String(defaultFileName || 'robur-pass.tcx'));
    const downloadsDir = app.getPath('downloads');
    const outPath = path.join(downloadsDir, safeName);
    fs.writeFileSync(outPath, String(tcxXml || ''), 'utf8');
    shell.showItemInFolder(outPath);
    await shell.openExternal('https://www.strava.com/upload/select');
    return { saved: true, filePath: outPath };
  });

  /* ---------- Standalone Custom Workouts & History ---------- */
  handleTrusted('workouts:list-custom', () => storage.loadCustomWorkouts());
  handleTrusted('workouts:save-custom', (_evt, workout) =>
    storage.saveCustomWorkout(workout)
  );
  handleTrusted('workouts:delete-custom', (_evt, workoutId) =>
    storage.deleteCustomWorkout(workoutId)
  );

  handleTrusted('history:list', () => storage.loadRideHistory());
  handleTrusted('history:append', (_evt, entry) => storage.appendRideHistory(entry));

  handleTrusted('file:import-zwo', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Importera .zwo-pass',
      filters: [{ name: 'Workout (.zwo, .xml)', extensions: ['zwo', 'xml'] }],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    const stat = fs.statSync(filePath);
    assertMaxFileBytes(stat.size, MAX_ZWO_FILE_BYTES);
    return {
      fileName: path.basename(filePath),
      content: fs.readFileSync(filePath, 'utf8'),
    };
  });

  handleTrusted('file:save-tcx', async (_evt, { defaultFileName, tcxXml } = {}) => {
    const safeDefault = path.basename(String(defaultFileName || 'robur-ride.tcx'));
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Spara pass som .TCX (1 Hz Watt + Puls)',
      defaultPath: safeDefault,
      filters: [{ name: 'Training Center XML (.tcx)', extensions: ['tcx'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    fs.writeFileSync(result.filePath, String(tcxXml || ''), 'utf8');
    return { saved: true, filePath: result.filePath };
  });

  handleTrusted('shell:open-external', async (_evt, url) => {
    if (isSafeExternalUrl(url)) {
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

    const savedStrava = storage.loadStravaAuth();
    stravaSession = new StravaWebSessionService({
      windowFactory: createStravaBrowserWindow,
      initialState: {
        connected: Boolean(savedStrava.webConnected),
        athleteName: savedStrava.athleteName || '',
      },
      onSaveState: (st) =>
        storage.saveStravaAuth({
          webConnected: Boolean(st.connected),
          athleteName: st.athleteName || '',
        }),
    });
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  setPowerSaveActive(false);
  stopRoburKeepAlive();
  if (process.platform !== 'darwin') app.quit();
});
