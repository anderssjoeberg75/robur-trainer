import { RoburFormaClient } from '../core/robur-api-client.js';
import { isValidHrZones } from '../core/workout-parser.js';

const STORAGE_PREFIX = 'robur_pwa_v1:';
const MAX_ZWO_FILE_BYTES = 1_048_576; // 1 MB
const DEFAULT_BASE_URL = 'https://app.roburformaai.app/api/v1/external';

const DEFAULT_SETTINGS = {
  ftpWatts: 200,
  weightKg: 78,
  maxHr: 186,
  restingHr: 55,
  useSimulator: false,
  customHrZones: null,
  baseUrl: DEFAULT_BASE_URL,
};

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeWebSettingsPatch(partial = {}, current = {}) {
  const out = {};
  const allowed = new Set([
    'ftpWatts',
    'weightKg',
    'maxHr',
    'restingHr',
    'useSimulator',
    'customHrZones',
  ]);
  for (const [k, v] of Object.entries(partial || {})) {
    if (allowed.has(k)) out[k] = v;
  }

  if ('ftpWatts' in out) {
    out.ftpWatts = Math.round(clampNum(out.ftpWatts, 60, 600, current.ftpWatts ?? 200));
  }
  if ('weightKg' in out) {
    out.weightKg = Number(clampNum(out.weightKg, 35, 200, current.weightKg ?? 78).toFixed(1));
  }
  const effectiveMaxHr =
    'maxHr' in out
      ? Math.round(clampNum(out.maxHr, 110, 230, current.maxHr ?? 186))
      : current.maxHr ?? 186;
  if ('maxHr' in out) {
    out.maxHr = effectiveMaxHr;
  }
  if ('restingHr' in out) {
    const maxAllowedRest = Math.min(110, effectiveMaxHr - 15);
    out.restingHr = Math.round(
      clampNum(out.restingHr, 30, Math.max(30, maxAllowedRest), current.restingHr ?? 55)
    );
  }
  if ('useSimulator' in out) {
    out.useSimulator = Boolean(out.useSimulator);
  }
  if ('customHrZones' in out) {
    out.customHrZones = isValidHrZones(out.customHrZones) ? out.customHrZones : null;
  }
  return out;
}

export function isSafeHttpsUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

export function sanitizeDownloadFileName(rawName, fallback = 'robur-ride.tcx') {
  const base = String(rawName || fallback)
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, '-');
  return base || fallback;
}

export function createMemoryKeyValueStore() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    keys: () => Array.from(map.keys()),
  };
}

function createBrowserKeyValueStore() {
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage) {
      const ls = globalThis.localStorage;
      return {
        getItem: (k) => ls.getItem(k),
        setItem: (k, v) => ls.setItem(k, v),
        removeItem: (k) => ls.removeItem(k),
        keys: () => {
          const out = [];
          for (let i = 0; i < ls.length; i++) {
            const key = ls.key(i);
            if (key) out.push(key);
          }
          return out;
        },
      };
    }
  } catch {
    // fallback to memory store if blocked
  }
  return createMemoryKeyValueStore();
}

function defaultOpenUrl(url) {
  if (typeof globalThis.window !== 'undefined' && typeof globalThis.window.open === 'function') {
    globalThis.window.open(url, '_blank', 'noopener,noreferrer');
  }
}

function defaultDownloadFile({ fileName, content, mimeType = 'application/vnd.garmin.tcx+xml' }) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    return { saved: false };
  }
  const blob = new Blob([String(content || '')], { type: mimeType });
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  return { saved: true, filePath: fileName };
}

export function createWebDesktopBridge({
  kvStore = createBrowserKeyValueStore(),
  fetchFn = globalThis.fetch,
  wakeLockApi = globalThis.navigator?.wakeLock || null,
  openUrlFn = defaultOpenUrl,
  downloadFileFn = defaultDownloadFile,
  bridgeBaseUrl = null,
} = {}) {
  let activeWakeLock = null;
  let activeRide = false;
  let bridgeMode = null; // null | 'local-node' | 'browser-only'
  const sessionExpiredListeners = new Set();

  const readJson = (suffix, fallback) => {
    try {
      const raw = kvStore.getItem(`${STORAGE_PREFIX}${suffix}`);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };

  const writeJson = (suffix, value) => {
    kvStore.setItem(`${STORAGE_PREFIX}${suffix}`, JSON.stringify(value));
  };

  const removeKey = (suffix) => {
    kvStore.removeItem(`${STORAGE_PREFIX}${suffix}`);
  };

  const resolveBridgeBase = () => {
    if (bridgeBaseUrl) return bridgeBaseUrl.replace(/\/+$/, '');
    const loc = globalThis.window?.location;
    if (
      loc &&
      loc.protocol === 'http:' &&
      (loc.hostname === '127.0.0.1' || loc.hostname === 'localhost')
    ) {
      return `${loc.origin}/api/bridge`;
    }
    return null;
  };

  const callLocalBridge = async (subPath, { method = 'GET', body } = {}) => {
    const base = resolveBridgeBase();
    if (!base || bridgeMode === 'browser-only') return null;

    if (bridgeMode === null) {
      try {
        const probe = await fetchFn(`${base}/status`, {
          headers: { 'X-Robur-Bridge': '1' },
        });
        bridgeMode = probe?.ok ? 'local-node' : 'browser-only';
      } catch {
        bridgeMode = 'browser-only';
      }
      if (bridgeMode !== 'local-node') return null;
    }

    const res = await fetchFn(`${base}${subPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Robur-Bridge': '1',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Lokalt bryggfel (HTTP ${res.status})`);
    }
    return data;
  };

  const loadLocalAuth = () =>
    readJson('robur_auth', { apiKey: '', email: '', autoUpload: true });

  const saveLocalAuth = (patch) => {
    const cur = loadLocalAuth();
    const next = { ...cur, ...patch };
    writeJson('robur_auth', next);
    return next;
  };

  const getPublicAuthStatus = () => {
    const a = loadLocalAuth();
    const loggedIn = Boolean(a.apiKey);
    return {
      loggedIn,
      email: loggedIn ? a.email || 'Anslutet konto (API)' : '',
      autoUpload: a.autoUpload !== false,
    };
  };

  const assertSafeZwoSize = (sizeBytes) => {
    if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_ZWO_FILE_BYTES) {
      throw new Error('Filen är för stor (max 1 MB tillåtet).');
    }
  };

  if (typeof globalThis.window !== 'undefined' && globalThis.window?.addEventListener) {
    globalThis.window.addEventListener('beforeunload', (e) => {
      if (activeRide) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  const bridge = {
    isWebPwa: true,
    usesNativeBlePicker: true,
    assertSafeZwoSize,

    async loadSettings() {
      const remote = await callLocalBridge('/settings');
      if (remote) return remote;
      const saved = readJson('settings', {});
      const clean = sanitizeWebSettingsPatch(saved, DEFAULT_SETTINGS);
      return {
        ...DEFAULT_SETTINGS,
        ...clean,
        storageWarnings: [],
        ...getPublicAuthStatus(),
      };
    },

    async consumeStorageWarnings() {
      return [];
    },

    async checkForUpdate() {
      return null;
    },

    async openReleasesPage() {
      await bridge.openExternal('https://github.com/anderssjoeberg75/robur-trainer/releases/latest');
    },

    async saveSettings(partial = {}) {
      const remote = await callLocalBridge('/settings', { method: 'POST', body: partial });
      if (remote) return remote;
      const curSaved = readJson('settings', DEFAULT_SETTINGS);
      const cur = { ...DEFAULT_SETTINGS, ...sanitizeWebSettingsPatch(curSaved, DEFAULT_SETTINGS) };
      const patch = sanitizeWebSettingsPatch(partial, cur);
      const next = { ...cur, ...patch };
      writeJson('settings', next);
      return {
        ...next,
        ...getPublicAuthStatus(),
      };
    },

    async getRoburAuthStatus() {
      const remote = await callLocalBridge('/robur/status');
      if (remote) return remote;
      return getPublicAuthStatus();
    },

    async loginRobur({ email = '', password = '' } = {}) {
      const remote = await callLocalBridge('/robur/login', {
        method: 'POST',
        body: { email, password },
      });
      if (remote) return remote;

      const candidateKey = String(password || '')
        .trim()
        .replace(/^Bearer\s+/i, '');
      if (!candidateKey) {
        throw new Error('Ange din API-nyckel från app.roburformaai.app i fältet Lösenord.');
      }

      const currentSettings = await bridge.loadSettings();
      const client = new RoburFormaClient({
        apiKey: candidateKey,
        baseUrl: DEFAULT_BASE_URL,
        fetchFn,
      });

      try {
        const statusInfo = await client.checkStatus();
        const bundle = await client.syncAthleteAndWorkouts({
          days: 14,
          fallbackFtp: currentSettings.ftpWatts,
          fallbackProfile: currentSettings,
        });
        const resolvedEmail =
          String(email || statusInfo?.raw?.email || 'RoburformaAI (API)').trim();
        saveLocalAuth({
          apiKey: candidateKey,
          email: resolvedEmail,
          autoUpload: true,
        });
        await bridge.saveSettings({
          ftpWatts: bundle.athlete.ftpWatts,
          weightKg: bundle.athlete.weightKg,
          maxHr: bundle.athlete.maxHr,
          restingHr: bundle.athlete.restingHr,
          customHrZones: bundle.hasRemoteHrZones ? bundle.hrZones : null,
        });
        return {
          status: 'authenticated',
          ...getPublicAuthStatus(),
          athlete: bundle.athlete,
        };
      } catch (err) {
        const msg = String(err?.message || '');
        if (/Failed to fetch|NetworkError|CORS/i.test(msg)) {
          throw new Error(
            'Webbläsarläget (PWA) kräver antingen en extern API-nyckel från app.roburformaai.app (klistra in i lösenordsfältet) eller den lokala signerade bryggan / Microsoft Store-appen.'
          );
        }
        throw err;
      }
    },

    async verifyRoburMfa(payload = {}) {
      const remote = await callLocalBridge('/robur/verify-mfa', {
        method: 'POST',
        body: payload,
      });
      if (remote) return remote;
      throw new Error('2FA-webbinloggning kräver Microsoft Store-appen eller lokal brygga.');
    },

    async openRoburWebLogin() {
      await bridge.openExternal('https://app.roburformaai.app');
      throw new Error(
        'I webb-/PWA-läget öppnades app.roburformaai.app i en ny flik — klistra in din API-nyckel i lösenordsfältet för direkt synk.'
      );
    },

    async setRoburAutoUpload(enabled) {
      const remote = await callLocalBridge('/robur/auto-upload', {
        method: 'POST',
        body: { autoUpload: Boolean(enabled) },
      });
      if (remote) return remote;
      saveLocalAuth({ autoUpload: Boolean(enabled) });
      return getPublicAuthStatus();
    },

    async logoutRobur() {
      const remote = await callLocalBridge('/robur/logout', { method: 'POST', body: {} });
      if (remote) return remote;
      removeKey('robur_auth');
      await bridge.saveSettings({ customHrZones: null });
      return getPublicAuthStatus();
    },

    async syncRoburWorkouts({ days = 14 } = {}) {
      const remote = await callLocalBridge('/robur/sync', {
        method: 'POST',
        body: { days },
      });
      if (remote) return remote;

      const auth = loadLocalAuth();
      if (!auth.apiKey) {
        throw new Error('Du är inte inloggad på RoburformaAI ännu.');
      }
      const s = await bridge.loadSettings();
      const client = new RoburFormaClient({
        apiKey: auth.apiKey,
        baseUrl: DEFAULT_BASE_URL,
        fetchFn,
      });
      const bundle = await client.syncAthleteAndWorkouts({
        days,
        fallbackFtp: s.ftpWatts,
        fallbackProfile: s,
      });
      await bridge.saveSettings({
        ftpWatts: bundle.athlete.ftpWatts,
        weightKg: bundle.athlete.weightKg,
        maxHr: bundle.athlete.maxHr,
        restingHr: bundle.athlete.restingHr,
        customHrZones: bundle.hasRemoteHrZones ? bundle.hrZones : null,
      });
      return bundle;
    },

    async uploadCompletedWorkout(payload) {
      const remote = await callLocalBridge('/robur/upload', {
        method: 'POST',
        body: payload,
      });
      if (remote) return remote;

      const auth = loadLocalAuth();
      if (!auth.apiKey) {
        throw new Error('Du är inte inloggad på RoburformaAI ännu.');
      }
      const client = new RoburFormaClient({
        apiKey: auth.apiKey,
        baseUrl: DEFAULT_BASE_URL,
        fetchFn,
      });
      return client.uploadCompletedWorkout(payload);
    },

    onRoburSessionExpired(callback) {
      if (typeof callback === 'function') sessionExpiredListeners.add(callback);
      return () => sessionExpiredListeners.delete(callback);
    },

    async getStravaStatus() {
      return readJson('strava_status', { connected: false, athleteName: '' });
    },

    async loginStrava() {
      const st = { connected: true, athleteName: 'Strava (.TCX Snabbuppladdning)' };
      writeJson('strava_status', st);
      await bridge.openExternal('https://www.strava.com/login');
      return st;
    },

    async disconnectStrava() {
      const st = { connected: false, athleteName: '' };
      writeJson('strava_status', st);
      return st;
    },

    async uploadStravaTcx({ tcxXml, title = 'RoburTrainer Pass' } = {}) {
      const slug = String(title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const fileName = sanitizeDownloadFileName(`${slug || 'robur-ride'}.tcx`);
      downloadFileFn({ fileName, content: tcxXml });
      await bridge.openExternal('https://www.strava.com/upload/select');
      return {
        status: 'pending',
        activityUrl: 'https://www.strava.com/upload/select',
      };
    },

    async listCustomWorkouts() {
      const remote = await callLocalBridge('/workouts');
      if (remote) return remote;
      const list = readJson('custom_workouts', []);
      return Array.isArray(list) ? list : [];
    },

    async saveCustomWorkout(workout) {
      const remote = await callLocalBridge('/workouts', { method: 'POST', body: workout });
      if (remote) return remote;
      const list = (await bridge.listCustomWorkouts()).filter((w) => w?.id !== workout?.id);
      const next = [workout, ...list];
      writeJson('custom_workouts', next);
      return next;
    },

    async deleteCustomWorkout(workoutId) {
      const remote = await callLocalBridge(`/workouts/${encodeURIComponent(String(workoutId || ''))}`, {
        method: 'DELETE',
      });
      if (remote) return remote;
      const next = (await bridge.listCustomWorkouts()).filter((w) => w?.id !== workoutId);
      writeJson('custom_workouts', next);
      return next;
    },

    async listHistory() {
      const remote = await callLocalBridge('/history');
      if (remote) return remote;
      const list = readJson('ride_history', []);
      return Array.isArray(list) ? list : [];
    },

    async appendHistory(entry) {
      const remote = await callLocalBridge('/history', { method: 'POST', body: entry });
      if (remote) return remote;
      const list = (await bridge.listHistory()).filter((item) => item?.id !== entry?.id);
      const next = [entry, ...list];
      writeJson('ride_history', next);
      return next;
    },

    async saveCompletedRide(ridePayload) {
      const remote = await callLocalBridge('/rides', { method: 'POST', body: ridePayload });
      if (remote) return remote;
      if (!ridePayload?.id) throw new Error('Saknar pass-ID');
      writeJson(`ride:${ridePayload.id}`, ridePayload);
      return { ok: true, id: ridePayload.id };
    },

    async getCompletedRide(rideId) {
      const remote = await callLocalBridge(`/rides/${encodeURIComponent(String(rideId || ''))}`);
      if (remote !== null) return remote;
      return readJson(`ride:${rideId}`, null);
    },

    async deleteRide(rideId) {
      removeKey(`ride:${rideId}`);
      const next = (await bridge.listHistory()).filter((item) => item?.id !== rideId);
      writeJson('ride_history', next);
      return next;
    },

    async backupHistory() {
      const history = await bridge.listHistory();
      const customWorkouts = await bridge.listCustomWorkouts();
      const rides = {};
      for (const item of history) {
        if (item?.id) {
          const full = await bridge.getCompletedRide(item.id);
          if (full) rides[item.id] = full;
        }
      }
      const fileName = sanitizeDownloadFileName('roburtrainer-backup.json');
      downloadFileFn({
        fileName,
        content: JSON.stringify({ version: 1, history, customWorkouts, rides }, null, 2),
        mimeType: 'application/json',
      });
      return { folder: fileName };
    },

    async restoreHistory() {
      if (typeof document === 'undefined') return null;
      return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.style.display = 'none';
        document.body.appendChild(input);
        let settled = false;
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          input.remove();
          fn();
        };
        input.addEventListener('cancel', () => finish(() => resolve(null)));
        input.addEventListener('change', async () => {
          const file = input.files?.[0];
          if (!file) {
            finish(() => resolve(null));
            return;
          }
          try {
            const parsed = JSON.parse(await file.text());
            let restored = 0;
            if (Array.isArray(parsed.customWorkouts)) {
              for (const wo of parsed.customWorkouts) await bridge.saveCustomWorkout(wo);
            }
            if (parsed.rides && typeof parsed.rides === 'object') {
              for (const ride of Object.values(parsed.rides)) {
                if (ride?.id) await bridge.saveCompletedRide(ride);
              }
            }
            if (Array.isArray(parsed.history)) {
              for (const h of parsed.history) {
                await bridge.appendHistory(h);
                restored += 1;
              }
            }
            finish(() => resolve({ restored }));
          } catch (err) {
            finish(() => reject(err));
          }
        });
        input.click();
      });
    },

    async updateRideUploads(rideId, uploads = {}) {
      const remote = await callLocalBridge(
        `/history/${encodeURIComponent(String(rideId || ''))}/uploads`,
        { method: 'POST', body: uploads }
      );
      if (remote) return remote;
      const list = await bridge.listHistory();
      const next = list.map((item) =>
        item?.id === rideId
          ? { ...item, uploads: { ...(item.uploads || {}), ...uploads } }
          : item
      );
      writeJson('ride_history', next);
      return next;
    },

    async setRideActive(active) {
      activeRide = Boolean(active);
      if (activeRide) {
        if (!activeWakeLock && wakeLockApi && typeof wakeLockApi.request === 'function') {
          try {
            activeWakeLock = await wakeLockApi.request('screen');
          } catch {
            activeWakeLock = null;
          }
        }
      } else if (activeWakeLock) {
        try {
          await activeWakeLock.release();
        } catch {
          // ignore
        }
        activeWakeLock = null;
      }
      return { active: activeRide };
    },

    async saveRideCheckpoint(checkpoint) {
      if (!checkpoint || typeof checkpoint !== 'object') return { ok: true };
      const remote = await callLocalBridge('/checkpoint', {
        method: 'POST',
        body: checkpoint,
      });
      if (remote) return remote;

      const cpId = String(checkpoint.rideId || 'default').replace(/[^A-Za-z0-9_-]/g, '');
      writeJson(`checkpoint:${cpId || 'default'}`, {
        ...checkpoint,
        updatedAtMs: checkpoint.updatedAtMs || Date.now(),
      });
      return { ok: true };
    },

    async loadRideCheckpoint(rideId = null) {
      const query = rideId ? `?rideId=${encodeURIComponent(String(rideId))}` : '';
      const remote = await callLocalBridge(`/checkpoint${query}`);
      if (remote !== null) return remote;

      if (rideId) {
        const cpId = String(rideId).replace(/[^A-Za-z0-9_-]/g, '');
        return readJson(`checkpoint:${cpId}`, null);
      }

      const prefix = `${STORAGE_PREFIX}checkpoint:`;
      let newest = null;
      for (const k of kvStore.keys()) {
        if (!k.startsWith(prefix)) continue;
        try {
          const item = JSON.parse(kvStore.getItem(k));
          if (
            item &&
            Array.isArray(item.samples) &&
            item.samples.length > 0 &&
            (!newest || (item.updatedAtMs || 0) > (newest.updatedAtMs || 0))
          ) {
            newest = item;
          }
        } catch {
          // skip corrupt
        }
      }
      return newest;
    },

    async clearRideCheckpoint(rideId = null) {
      const query = rideId ? `?rideId=${encodeURIComponent(String(rideId))}` : '';
      const remote = await callLocalBridge(`/checkpoint${query}`, { method: 'DELETE' });
      if (remote) return remote;

      if (rideId) {
        const cpId = String(rideId).replace(/[^A-Za-z0-9_-]/g, '');
        removeKey(`checkpoint:${cpId}`);
      } else {
        const prefix = `${STORAGE_PREFIX}checkpoint:`;
        for (const k of kvStore.keys()) {
          if (k.startsWith(prefix)) kvStore.removeItem(k);
        }
      }
      return { ok: true };
    },

    async importZwoFile() {
      if (typeof document === 'undefined') return null;
      return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zwo,.xml,application/xml,text/xml';
        input.style.display = 'none';
        document.body.appendChild(input);

        let settled = false;
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          input.remove();
          fn();
        };

        input.addEventListener('cancel', () => finish(() => resolve(null)));
        input.addEventListener('change', async () => {
          const file = input.files?.[0];
          if (!file) {
            finish(() => resolve(null));
            return;
          }
          try {
            assertSafeZwoSize(file.size);
            const content = await file.text();
            finish(() => resolve({ fileName: file.name, content }));
          } catch (err) {
            finish(() => reject(err));
          }
        });

        input.click();
      });
    },

    async saveTcxFile({ defaultFileName, tcxXml } = {}) {
      const safeName = sanitizeDownloadFileName(defaultFileName, 'robur-ride.tcx');
      return downloadFileFn({ fileName: safeName, content: tcxXml });
    },

    async openExternal(url) {
      if (isSafeHttpsUrl(url)) {
        const normalized = new URL(url).toString();
        openUrlFn(normalized);
      }
    },

    onBleDevicesUpdated() {
      return () => {};
    },
    async selectBleDevice() {
      return { ok: true };
    },
    async cancelBleSelection() {
      return { ok: true };
    },
  };

  return bridge;
}
