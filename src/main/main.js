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
  sameFileUrl,
  assertTrustedIpcSender,
  sanitizeSettingsPatch,
  safeBaseUrl,
  isSafeExternalUrl,
  assertMaxFileBytes,
} from './ipc-security.js';
import { RELEASES_PAGE, findNewerRelease } from '../core/update-check.js';
import { configureWindowsDesktopIdentity } from './windows-desktop.js';
import {
  RoburFormaClient,
  isCyclingOrEnduranceSession,
  isWithinPlanWindow,
  sortByScheduledDate,
} from '../core/robur-api-client.js';
import {
  RoburAuthService,
  sanitizeSessionCookie,
  shouldNotifySessionExpired,
} from '../core/robur-auth-service.js';
import {
  STRAVA_PARTITION,
  StravaWebSessionService,
  isAllowedAuthNavigationUrl,
} from './strava-web-session.js';
import { toNetworkError } from '../core/format.js';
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
// Computers with two graphics chips: draw the 3D world on the fast one
app.commandLine.appendSwitch('force_high_performance_gpu');

let mainWindow = null;
let storage = null;
let pendingBleCallback = null;
let roburAuth = null;
let stravaSession = null;
let keepAliveTimer = null;
let pendingMfaLoginContext = null;
let isRideActive = false;
let activeUploads = 0;
let isClosingConfirmed = false;
let powerBlockerId = null;

const hasSingleInstanceLock = configureWindowsDesktopIdentity(
  app,
  () => mainWindow,
  process.platform,
  () => {
    if (storage) createMainWindow();
  }
);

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

function lockDownAuthPartitions() {
  for (const partition of [STRAVA_PARTITION, ROBUR_PARTITION]) {
    const ses = session.fromPartition(partition);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
  }
}

function attachAuthWindowGuards(win, provider, baseTitle) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guardNav = (event, targetUrl) => {
    if (!isAllowedAuthNavigationUrl(targetUrl, provider)) {
      event.preventDefault();
    }
  };
  win.webContents.on('will-navigate', guardNav);
  win.webContents.on('will-redirect', guardNav);
  win.webContents.on('did-navigate', (_evt, navUrl) => {
    if (win.isDestroyed()) return;
    try {
      const host = new URL(navUrl).hostname;
      if (host) win.setTitle(`${baseTitle} (${host})`);
    } catch {
      // ignore
    }
  });
}

function notifyRendererRoburExpired() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('robur:session-expired');
  }
}

function createMainWindow() {
  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  isClosingConfirmed = false;
  const iconPath = path.join(__dirname, '..', 'renderer', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b101b',
    title: 'RoburIndoorCycling — Wahoo KICKR • Puls • RoburformaAI • Strava',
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

  // Block untrusted navigations, popups, and web permission prompts (#2, #52)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!sameFileUrl(targetUrl, APP_URL)) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false);
    }
  );
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);

  mainWindow.webContents.on(
    'select-bluetooth-device',
    (event, deviceList, callback) => {
      event.preventDefault();
      pendingBleCallback = callback;
      const cleanDevices = (deviceList || []).map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName || `Okänd BLE-enhet (${String(d.deviceId || '').slice(0, 8)})`,
      }));
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ble:devices-updated', cleanDevices);
      }
    }
  );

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
          'Du har ett pågående träningspass som inte är avslutat och sparat. Vill du verkligen stänga RoburIndoorCycling?',
      });
      if (choice === 0) {
        event.preventDefault();
        return;
      }
      isClosingConfirmed = true;
    } else if (activeUploads > 0 && !isClosingConfirmed) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: ['Vänta', 'Stäng ändå'],
        defaultId: 0,
        cancelId: 0,
        title: 'Passet skickas',
        message:
          'Ett pass håller på att skickas. Stänger du nu försöker RoburIndoorCycling skicka det igen nästa gång du startar.',
      });
      if (choice === 0) {
        event.preventDefault();
        return;
      }
      isClosingConfirmed = true;
    }
    setPowerSaveActive(false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Load via APP_URL so path encoding (~, %, [, ]) matches IPC sender checks 1:1 (#52)
  mainWindow.loadURL(APP_URL);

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
        app.exit(1);
        return;
      }
      app.quit();
    });
  }
}

/* ---------- RoburformaAI Session Keep-Alive (#39) ---------- */
function startRoburKeepAlive() {
  stopRoburKeepAlive();
  keepAliveTimer = setInterval(async () => {
    if (roburAuth?.sessionCookie) {
      const state = await roburAuth.pingSession();
      if (state === 'expired') {
        storage.saveRoburSession({ sessionCookie: '' });
        const hasPersistentApiKey = Boolean(storage.loadSettings().apiKey);
        if (shouldNotifySessionExpired({ hasPersistentApiKey })) {
          notifyRendererRoburExpired();
        }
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
  const clean = sanitizeSessionCookie(cookieStr);
  if (!clean) return;
  const partSession = session.fromPartition(ROBUR_PARTITION);
  for (const pair of clean.split(';').map((p) => p.trim()).filter(Boolean)) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    await partSession.cookies.set({
      url: ROBUR_ORIGIN,
      name,
      value,
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    });
  }
}

async function readSummaryViaAuthenticatedDom() {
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
  attachAuthWindowGuards(bgWin, 'robur', 'RoburformaAI Synk');

  try {
    await bgWin.loadURL(ROBUR_ORIGIN);
    await new Promise((r) => setTimeout(r, 1400));

    return await bgWin.webContents.executeJavaScript(`
      (() => ({
        user: window.currentUser || null,
        summary: window.cachedSummary || null,
      }))();
    `);
  } catch {
    return null;
  } finally {
    if (!bgWin.isDestroyed()) bgWin.destroy();
  }
}

function getPublicRoburAuthStatus() {
  const rs = storage.loadRoburSession();
  const s = storage.loadSettings();
  const loggedIn = Boolean(rs.sessionCookie || s.apiKey);
  return {
    loggedIn,
    email: loggedIn ? rs.email || (s.apiKey ? 'Anslutet konto' : '') : '',
    rememberedEmail: rs.email || '',
    autoUpload: rs.autoUpload !== false,
  };
}

function buildRoburClient() {
  const rs = storage.loadRoburSession();
  const s = storage.loadSettings();
  return new RoburFormaClient({
    apiKey: s.apiKey || '',
    sessionCookie: rs.sessionCookie || '',
    baseUrl: safeBaseUrl(s.baseUrl),
  });
}

function openInteractiveRoburLoginWindow() {
  return new Promise((resolve, reject) => {
    const baseTitle = 'Logga in på RoburformaAI';
    const loginWin = new BrowserWindow({
      width: 520,
      height: 720,
      parent: mainWindow || undefined,
      modal: true,
      backgroundColor: '#0b101b',
      title: baseTitle,
      autoHideMenuBar: true,
      webPreferences: {
        partition: ROBUR_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    attachAuthWindowGuards(loginWin, 'robur', baseTitle);

    let finished = false;
    const pollTimer = setInterval(async () => {
      if (finished || loginWin.isDestroyed()) {
        clearInterval(pollTimer);
        return;
      }
      try {
        const partSession = session.fromPartition(ROBUR_PARTITION);
        const allCookies = await partSession.cookies.get({ url: ROBUR_ORIGIN });
        const hcSess = allCookies.find((c) => c.name === 'healthchat_session' && c.value);
        const legacySess = allCookies.find((c) => c.name === 'session_token' && c.value);
        const devCookie = allCookies.find((c) => c.name === 'hc_device' && c.value);
        const primary = hcSess || legacySess;
        if (primary) {
          const rawCombined = devCookie
            ? `${primary.name}=${primary.value}; hc_device=${devCookie.value}`
            : `${primary.name}=${primary.value}`;
          const cookieStr = sanitizeSessionCookie(rawCombined);
          if (!cookieStr) return;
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
            // Clear any legacy v1 API key so accounts never mix (#43)
            storage.saveSettings({
              ...sanitizeSettingsPatch(me.athlete, currentSettings),
              apiKey: '',
            });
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

    loginWin.loadURL(ROBUR_ORIGIN).catch((err) => {
      // Redirects abort the original load; that is not a failure
      if (finished || err?.code === 'ERR_ABORTED') return;
      reject(toNetworkError(err));
      if (!loginWin.isDestroyed()) loginWin.close();
    });
  });
}

/* ---------- Strava Direct Web Login & Session Window Factory (#42) ---------- */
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
  attachAuthWindowGuards(win, 'strava', title);
  return win;
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (evt, ...args) => {
    assertTrustedIpcSender(evt, APP_URL);
    return handler(evt, ...args);
  });
}

async function trackUpload(fn) {
  activeUploads += 1;
  try {
    return await fn();
  } finally {
    activeUploads -= 1;
  }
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

  handleTrusted('storage:consume-warnings', () => storage.consumeWarnings());

  handleTrusted('settings:save', (_evt, partial) => {
    const current = storage.loadSettings();
    const cleanPatch = sanitizeSettingsPatch(partial, current);
    delete cleanPatch.apiKey;
    const saved = storage.saveSettings(cleanPatch);
    return {
      ...saved,
      baseUrl: safeBaseUrl(saved.baseUrl),
      apiKey: undefined,
      ...getPublicRoburAuthStatus(),
    };
  });

  /* ---------- Active Ride Guard, Sleep Blocker & Checkpoints (#12, #28, #46) ---------- */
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

  handleTrusted('ride:load-checkpoint', (_evt, rideId = null) =>
    storage.loadActiveRideCheckpoint(rideId)
  );

  handleTrusted('ride:clear-checkpoint', (_evt, rideId = null) => {
    storage.clearActiveRideCheckpoint(rideId);
    return { ok: true };
  });

  /* ---------- RoburformaAI Simple Email/Password (+ 2FA) Login ---------- */
  handleTrusted('robur:auth-status', () => getPublicRoburAuthStatus());

  handleTrusted('robur:login', async (_evt, { email, password, keepSignedIn = true } = {}) => {
    const s = storage.loadSettings();
    pendingMfaLoginContext = null;

    // Support direct hck_ API key paste in password field as well
    const trimmedSecret = String(password || '').trim();
    if (trimmedSecret.startsWith('hck_')) {
      const directClient = new RoburFormaClient({
        apiKey: trimmedSecret,
        baseUrl: safeBaseUrl(s.baseUrl),
      });
      await directClient.checkStatus();
      const bundle = await directClient.syncAthleteAndWorkouts({
        days: 14,
        fallbackFtp: s.ftpWatts,
        fallbackProfile: s,
      });
      const resolvedEmail = String(email || 'RoburformaAI (API)').trim();
      storage.saveRoburSession({
        email: resolvedEmail,
        sessionCookie: '',
      });
      storage.saveSettings({
        ...sanitizeSettingsPatch(bundle.athlete, s),
        apiKey: keepSignedIn !== false ? trimmedSecret : '',
      });
      return {
        status: 'authenticated',
        ...getPublicRoburAuthStatus(),
        email: resolvedEmail,
        loggedIn: true,
        athlete: bundle.athlete,
      };
    }

    const res = await roburAuth.login({
      email,
      password,
      fallbackFtp: s.ftpWatts,
      fallbackProfile: s,
    });

    if (res.status === 'mfa_required') {
      pendingMfaLoginContext = {
        mfaChallengeId: res.mfaChallengeId,
        password,
        keepSignedIn: keepSignedIn !== false,
        expiresAt: Date.now() + 5 * 60_000,
      };
      return res;
    }

    let persistentApiKey = '';
    if (keepSignedIn !== false) {
      const minted = await roburAuth.mintPersistentApiKey({
        currentPassword: password,
      });
      persistentApiKey = minted?.apiKey || '';
    }

    storage.saveRoburSession({
      email: res.email,
      sessionCookie: res.sessionCookie,
    });
    storage.saveSettings({
      ...sanitizeSettingsPatch(res.athlete, s),
      apiKey: persistentApiKey,
    });
    startRoburKeepAlive();

    return {
      status: 'authenticated',
      ...getPublicRoburAuthStatus(),
      athlete: res.athlete,
    };
  });

  handleTrusted('robur:verify-mfa', async (_evt, { mfaChallengeId, code, keepSignedIn = true } = {}) => {
    const s = storage.loadSettings();
    const ctx =
      pendingMfaLoginContext &&
      pendingMfaLoginContext.mfaChallengeId === mfaChallengeId &&
      pendingMfaLoginContext.expiresAt > Date.now()
        ? pendingMfaLoginContext
        : null;
    pendingMfaLoginContext = null;

    const res = await roburAuth.verifyMfa({
      mfaChallengeId,
      code,
      fallbackFtp: s.ftpWatts,
      fallbackProfile: s,
    });

    let persistentApiKey = '';
    if (keepSignedIn !== false && ctx?.keepSignedIn !== false && ctx?.password) {
      const minted = await roburAuth.mintPersistentApiKey({
        currentPassword: ctx.password,
        mfaCode: code,
      });
      persistentApiKey = minted?.apiKey || '';
    }

    storage.saveRoburSession({
      email: res.email,
      sessionCookie: res.sessionCookie,
    });
    storage.saveSettings({
      ...sanitizeSettingsPatch(res.athlete, s),
      apiKey: persistentApiKey,
    });
    startRoburKeepAlive();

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
    pendingMfaLoginContext = null;
    const prevEmail = storage.loadRoburSession().email || '';
    await roburAuth.logout();
    let diskErr = null;
    try {
      storage.clearRoburSession();
      if (prevEmail) {
        storage.saveRoburSession({ email: prevEmail, sessionCookie: '' });
      }
      // Explicitly pass apiKey: '' and customHrZones: null (#43, #47)
      storage.saveSettings({ apiKey: '', customHrZones: null });
    } catch (err) {
      diskErr = err;
    }
    try {
      await session.fromPartition(ROBUR_PARTITION).clearStorageData();
    } catch {
      // ignore
    }
    if (diskErr) throw diskErr;
    return getPublicRoburAuthStatus();
  });

  handleTrusted('robur:sync-all', async (_evt, { days = 14 } = {}) => {
    const s = storage.loadSettings();
    const rs = storage.loadRoburSession();

    // 1. Try External REST API first
    try {
      const client = buildRoburClient();
      const bundle = await client.syncAthleteAndWorkouts({
        days,
        fallbackFtp: s.ftpWatts,
        fallbackProfile: s,
      });
      const p = bundle.providedFields || {};
      const latestSettings = storage.loadSettings();
      const syncPatch = {
        ...(p.ftpWatts ? { ftpWatts: bundle.athlete.ftpWatts } : {}),
        ...(p.weightKg ? { weightKg: bundle.athlete.weightKg } : {}),
        ...(p.maxHr
          ? { maxHr: bundle.athlete.maxHr, maxHrSource: 'remote' }
          : latestSettings.maxHrSource === 'default' && bundle.athlete.maxHr
            ? { maxHr: bundle.athlete.maxHr, maxHrSource: 'default' }
            : {}),
        ...(p.restingHr ? { restingHr: bundle.athlete.restingHr } : {}),
        customHrZones: bundle.hasRemoteHrZones ? bundle.hrZones : null,
      };
      const saved = storage.saveSettings(sanitizeSettingsPatch(syncPatch, latestSettings));
      return {
        ...bundle,
        athlete: {
          ...bundle.athlete,
          ftpWatts: saved.ftpWatts,
          weightKg: saved.weightKg,
          maxHr: saved.maxHr,
          maxHrSource: saved.maxHrSource,
          restingHr: saved.restingHr,
        },
      };
    } catch (primaryErr) {
      if (!rs.sessionCookie) throw primaryErr;
      roburAuth.sessionCookie = rs.sessionCookie;
      const me = await roburAuth.checkSession(s.ftpWatts, s);
      if (!me) {
        storage.saveRoburSession({ sessionCookie: '' });
        notifyRendererRoburExpired();
        throw new Error('Din session har gått ut — logga in igen på RoburformaAI.');
      }

      const domData = await readSummaryViaAuthenticatedDom();
      if (!domData?.summary) {
        // Do not wipe UI list with fake empty result if DOM summary wasn't readable (#49)
        throw primaryErr;
      }

      const sum = domData.summary;
      const rawPlan =
        sum?.training_plan?.sessions ||
        sum?.planned_sessions ||
        sum?.plan ||
        [];

      const plannedWorkouts = [];
      const skippedWorkouts = [];
      if (Array.isArray(rawPlan)) {
        for (const item of rawPlan) {
          if (!item || item.status === 'done' || item.status === 'skipped_illness') continue;
          if (!isCyclingOrEnduranceSession(item)) continue;
          if (!isWithinPlanWindow(item, days)) continue;
          try {
            plannedWorkouts.push(normalizeRoburPlannedWorkout(item, me.athlete.ftpWatts));
          } catch (err) {
            skippedWorkouts.push({
              title: item?.title || 'Namnlöst pass',
              reason: err?.message || 'Kunde inte tolkas',
            });
          }
        }
      }

      storage.saveSettings(sanitizeSettingsPatch(me.athlete, s));
      const hrZones =
        s.customHrZones || computeLocalHrZones(me.athlete.maxHr, me.athlete.restingHr);

      return {
        athlete: me.athlete,
        hrZones,
        hasRemoteHrZones: Boolean(s.customHrZones),
        readiness: {
          hrv: sum?.latest?.hrv || null,
          restingHr: me.athlete.restingHr,
          bodyBattery: sum?.latest?.body_battery || null,
          sleepHours: sum?.latest?.sleep_hours || null,
        },
        plannedWorkouts: sortByScheduledDate(plannedWorkouts),
        skippedWorkouts,
      };
    }
  });

  handleTrusted('robur:upload-workout', async (_evt, payload) => {
    const client = buildRoburClient();
    return trackUpload(() => client.uploadCompletedWorkout(payload));
  });

  /* ---------- Strava Direct Login & Auto-Upload ---------- */
  handleTrusted('strava:status', () => stravaSession.getStatus());

  handleTrusted('strava:login', async () => stravaSession.openInteractiveLogin());

  handleTrusted('strava:disconnect', async () => {
    let diskErr = null;
    try {
      storage.clearStravaAuth();
    } catch (err) {
      diskErr = err;
    }
    const status = await stravaSession.logout(async () => {
      try {
        await session.fromPartition(STRAVA_PARTITION).clearStorageData();
      } catch {
        // ignore
      }
    });
    if (diskErr) throw diskErr;
    return status;
  });

  handleTrusted('strava:upload-tcx', async (_evt, payload) =>
    trackUpload(async () => {
      const res = await stravaSession.uploadTcxActivity(payload);
      const rideId = payload?.rideId;
      if (rideId && /^ride-\d+$/.test(String(rideId))) {
        try {
          storage.updateRideUploadStatus(String(rideId), {
            strava: res?.pending ? 'pending' : 'sent',
          });
        } catch {
          // ignore if ride history row is not present yet
        }
      }
      return res;
    })
  );

  /* ---------- Standalone Custom Workouts, Unlimited History & Per-Ride Payloads (#41) ---------- */
  handleTrusted('workouts:list-custom', () => storage.loadCustomWorkouts());
  handleTrusted('workouts:save-custom', (_evt, workout) =>
    storage.saveCustomWorkout(workout)
  );
  handleTrusted('workouts:delete-custom', (_evt, workoutId) =>
    storage.deleteCustomWorkout(workoutId)
  );

  handleTrusted('history:list', () => storage.loadRideHistory());
  handleTrusted('history:append', (_evt, entry) => storage.appendRideHistory(entry));
  handleTrusted('history:save-ride', (_evt, ridePayload) =>
    storage.saveCompletedRide(ridePayload)
  );
  handleTrusted('history:get-ride', (_evt, rideId) => storage.loadCompletedRide(rideId));
  handleTrusted('history:update-uploads', (_evt, { rideId, uploads } = {}) =>
    storage.updateRideUploadStatus(rideId, uploads)
  );

  handleTrusted('history:delete-ride', (_evt, rideId) => storage.deleteRide(rideId));
  handleTrusted('history:backup', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Välj var säkerhetskopian ska sparas',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return { folder: storage.backupTo(result.filePaths[0]) };
  });
  handleTrusted('history:restore', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Välj mappen med säkerhetskopian (RoburIndoorCycling-backup-…)',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return storage.restoreFrom(result.filePaths[0]);
  });

  handleTrusted('app:check-update', () =>
    app.isPackaged ? findNewerRelease(app.getVersion()) : null
  );
  handleTrusted('app:open-releases', () => shell.openExternal(RELEASES_PAGE));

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

function resolveDesktopDataBaseDir() {
  const userDataDir = app.getPath('userData');
  const newDir = path.join(userDataDir, 'robur-indoor-cycling-data');
  if (fs.existsSync(newDir)) return newDir;
  const sameRootLegacy = path.join(userDataDir, 'robur-trainer-data');
  if (fs.existsSync(sameRootLegacy)) return sameRootLegacy;
  const appDataLegacy = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'RoburTrainer', 'robur-trainer-data')
    : '';
  if (appDataLegacy && fs.existsSync(appDataLegacy)) return appDataLegacy;
  return newDir;
}

if (hasSingleInstanceLock) {
  app.whenReady().then(() => {
    lockDownAuthPartitions();

    let savedSession;
    let savedStrava;
    try {
      storage = new AppStorage({
        baseDir: resolveDesktopDataBaseDir(),
        cipher: safeStorage,
      });
      // The files are first read here, so a locked file must be caught here too (#62)
      savedSession = storage.loadRoburSession();
      savedStrava = storage.loadStravaAuth();
    } catch (err) {
      dialog.showErrorBox(
        'Kunde inte läsa dina inställningar just nu',
        `En fil i programmets datamapp är tillfälligt låst av ett annat program (t.ex. antivirus eller säkerhetskopiering).\n\nStäng eventuella låsande program och försök starta RoburIndoorCycling igen.\n\nTeknisk info: ${err?.message || err}`
      );
      app.exit(1);
      return;
    }

    roburAuth = new RoburAuthService({
      origin: ROBUR_ORIGIN,
      sessionCookie: savedSession.sessionCookie,
    });
    if (savedSession.sessionCookie) {
      startRoburKeepAlive();
    }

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
  }).catch((err) => {
    // Never keep running without a window: the process would hold the single-instance lock (#62)
    dialog.showErrorBox('RoburIndoorCycling kunde inte starta', String(err?.message || err));
    app.exit(1);
  });
}

app.on('window-all-closed', () => {
  setPowerSaveActive(false);
  stopRoburKeepAlive();
  if (process.platform !== 'darwin') app.quit();
});
