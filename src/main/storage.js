import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROBUR_BASE_URL, safeBaseUrl } from './ipc-security.js';
import { isValidHrZones } from '../core/workout-parser.js';

const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

function readFileWithRetry(filePath, maxAttempts = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(15 * attempt);
    }
  }
  throw lastErr;
}

function renameWithRetry(srcPath, destPath, maxAttempts = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(15 * attempt);
    }
  }
  throw lastErr;
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameWithRetry(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  let text;
  try {
    text = readFileWithRetry(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { data: fallback, corrupted: false };
    // Never treat a locked/busy file as corrupt or overwrite it with empty defaults (#51)
    throw err;
  }

  try {
    return {
      data: JSON.parse(text),
      corrupted: false,
    };
  } catch {
    renameWithRetry(filePath, `${filePath}.corrupt-${Date.now()}`);
    return { data: fallback, corrupted: true };
  }
}

function assertValidRideId(rideId) {
  const clean = String(rideId || '');
  if (!/^ride-\d+$/.test(clean)) {
    throw new Error(`Ogiltigt pass-ID: ${clean}`);
  }
  return clean;
}

function sanitizeCheckpointId(rawId) {
  const clean = String(rawId || 'default').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(clean)) {
    throw new Error('Ogiltigt checkpoint-ID.');
  }
  return clean;
}

/**
 * Atomic, corruption- and lock-resilient local desktop storage for standalone athlete profile,
 * encrypted RoburformaAI & Strava credentials, custom workouts, isolated per-ride crash
 * checkpoints, unlimited deduplicated history, and full 1 Hz per-ride payloads.
 */
export class AppStorage {
  constructor({ baseDir, cipher = null }) {
    this.baseDir = baseDir;
    this.cipher = cipher;
    this.settingsPath = path.join(baseDir, 'settings.json');
    this.roburSessionPath = path.join(baseDir, 'robur-session.json');
    this.stravaPath = path.join(baseDir, 'strava-auth.json');
    this.customWorkoutsPath = path.join(baseDir, 'custom-workouts.json');
    this.historyPath = path.join(baseDir, 'ride-history.json');
    this.activeRidePath = path.join(baseDir, 'active-ride.json');
    this.ridesDir = path.join(baseDir, 'rides');
    this.checkpointsDir = path.join(baseDir, 'checkpoints');
    this._localAesKeyPath = path.join(baseDir, '.local-keystore.key');
    this._cachedAesKey = null;
    this.warnings = [];

    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(this.ridesDir, { recursive: true });
    fs.mkdirSync(this.checkpointsDir, { recursive: true });
  }

  consumeWarnings() {
    const out = [...this.warnings];
    this.warnings.length = 0;
    return out;
  }

  _getLocalAesKey() {
    if (this._cachedAesKey) return this._cachedAesKey;
    try {
      const existing = fs.readFileSync(this._localAesKeyPath);
      if (existing.length === 32) {
        this._cachedAesKey = existing;
        return existing;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const freshKey = crypto.randomBytes(32);
    fs.writeFileSync(this._localAesKeyPath, freshKey, { mode: 0o600 });
    this._cachedAesKey = freshKey;
    return freshKey;
  }

  _encryptSecret(plain) {
    if (!plain) return {};
    if (this.cipher) {
      if (!this.cipher.isEncryptionAvailable?.()) {
        throw new Error(
          'Windows DPAPI-kryptering är inte tillgänglig; vägrar spara hemlighet i klartext.'
        );
      }
      return { enc: this.cipher.encryptString(String(plain)).toString('base64') };
    }
    // Fallback AES-256-GCM encryption so secrets are never written in plaintext on disk (#33)
    const key = this._getLocalAesKey();
    const iv = crypto.randomBytes(12);
    const aes = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([aes.update(String(plain), 'utf8'), aes.final()]);
    const tag = aes.getAuthTag();
    return {
      aes256gcm: `${iv.toString('base64')}.${tag.toString('base64')}.${ct.toString('base64')}`,
    };
  }

  _decryptSecret(wrapper) {
    if (!wrapper) return { value: '', failed: false };
    if (wrapper.enc) {
      if (!this.cipher?.isEncryptionAvailable?.()) {
        return { value: '', failed: true };
      }
      try {
        return {
          value: this.cipher.decryptString(Buffer.from(wrapper.enc, 'base64')),
          failed: false,
        };
      } catch {
        return { value: '', failed: true };
      }
    }
    if (wrapper.aes256gcm) {
      try {
        const [ivB64, tagB64, ctB64] = String(wrapper.aes256gcm).split('.');
        const key = this._getLocalAesKey();
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(ivB64, 'base64')
        );
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        const pt = Buffer.concat([
          decipher.update(Buffer.from(ctB64, 'base64')),
          decipher.final(),
        ]);
        return { value: pt.toString('utf8'), failed: false };
      } catch {
        return { value: '', failed: true };
      }
    }
    return { value: wrapper.plainTestOnly || '', failed: false };
  }

  loadSettings() {
    const defaults = {
      ftpWatts: 200,
      weightKg: 78,
      maxHr: 186,
      restingHr: 55,
      customHrZones: null,
      apiKey: '',
      baseUrl: DEFAULT_ROBUR_BASE_URL,
      useSimulator: false,
      decryptionWarning: false,
    };

    const { data: raw, corrupted } = readJsonSafe(this.settingsPath, null);
    if (corrupted) {
      this.warnings.push('Inställningsfilen (settings.json) var skadad och säkerhetskopierades.');
    }
    if (!raw || typeof raw !== 'object') return defaults;

    let apiKey = '';
    let decryptionWarning = false;
    if (raw.encryptedApiKeyBase64) {
      const dec = this._decryptSecret({ enc: raw.encryptedApiKeyBase64 });
      apiKey = dec.value;
      decryptionWarning = dec.failed;
    } else if (raw.apiKeyAes256Gcm) {
      const dec = this._decryptSecret({ aes256gcm: raw.apiKeyAes256Gcm });
      apiKey = dec.value;
      decryptionWarning = dec.failed;
    } else if (raw.apiKeyTestOnly && !this.cipher) {
      apiKey = raw.apiKeyTestOnly;
    }

    return {
      ...defaults,
      ftpWatts: Number(raw.ftpWatts) || defaults.ftpWatts,
      weightKg: Number(raw.weightKg) || defaults.weightKg,
      maxHr: Number(raw.maxHr) || defaults.maxHr,
      restingHr: Number(raw.restingHr) || defaults.restingHr,
      customHrZones: isValidHrZones(raw.customHrZones) ? raw.customHrZones : null,
      baseUrl: safeBaseUrl(raw.baseUrl, DEFAULT_ROBUR_BASE_URL),
      useSimulator: Boolean(raw.useSimulator),
      apiKey,
      decryptionWarning,
    };
  }

  saveSettings(next = {}) {
    const { data: existingRaw } = readJsonSafe(this.settingsPath, {});
    const current = this.loadSettings();
    const merged = { ...current, ...next };

    const toDisk = {
      ftpWatts: merged.ftpWatts,
      weightKg: merged.weightKg,
      maxHr: merged.maxHr,
      restingHr: merged.restingHr,
      customHrZones: isValidHrZones(merged.customHrZones) ? merged.customHrZones : null,
      baseUrl: safeBaseUrl(merged.baseUrl, DEFAULT_ROBUR_BASE_URL),
      useSimulator: Boolean(merged.useSimulator),
    };

    if ('apiKey' in next) {
      if (next.apiKey) {
        const wrapped = this._encryptSecret(next.apiKey);
        if (wrapped.enc) toDisk.encryptedApiKeyBase64 = wrapped.enc;
        else if (wrapped.aes256gcm) toDisk.apiKeyAes256Gcm = wrapped.aes256gcm;
      }
      // If next.apiKey === '', omit encrypted key fields completely (#43)
    } else if (existingRaw?.encryptedApiKeyBase64) {
      toDisk.encryptedApiKeyBase64 = existingRaw.encryptedApiKeyBase64;
    } else if (existingRaw?.apiKeyAes256Gcm) {
      toDisk.apiKeyAes256Gcm = existingRaw.apiKeyAes256Gcm;
    }

    writeJsonAtomic(this.settingsPath, toDisk);
    return merged;
  }

  /* ---------- RoburformaAI Direct Login Session Storage ---------- */
  loadRoburSession() {
    const empty = {
      email: '',
      sessionCookie: '',
      autoUpload: true,
    };
    const { data: raw, corrupted } = readJsonSafe(this.roburSessionPath, null);
    if (corrupted) {
      this.warnings.push('Inloggningssessionen var skadad och återställdes.');
    }
    if (!raw || typeof raw !== 'object') return empty;
    return {
      email: raw.email || '',
      sessionCookie: this._decryptSecret(raw.sessionCookie).value,
      autoUpload: raw.autoUpload !== false,
    };
  }

  saveRoburSession(partial = {}) {
    const { data: existingRaw } = readJsonSafe(this.roburSessionPath, {});
    const cur = this.loadRoburSession();
    const merged = { ...cur, ...partial };

    const toDisk = {
      email: merged.email || '',
      sessionCookie:
        'sessionCookie' in partial
          ? this._encryptSecret(merged.sessionCookie)
          : existingRaw?.sessionCookie || {},
      autoUpload: merged.autoUpload !== false,
    };
    writeJsonAtomic(this.roburSessionPath, toDisk);
    return merged;
  }

  clearRoburSession() {
    if (fs.existsSync(this.roburSessionPath)) {
      fs.unlinkSync(this.roburSessionPath);
    }
  }

  /* ---------- Strava Encrypted & Web Session Storage ---------- */
  loadStravaAuth() {
    const empty = {
      webConnected: false,
      clientId: '',
      clientSecret: '',
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
      athleteName: '',
    };
    const { data: raw } = readJsonSafe(this.stravaPath, null);
    if (!raw || typeof raw !== 'object') return empty;
    return {
      webConnected: Boolean(raw.webConnected),
      clientId: raw.clientId || '',
      clientSecret: this._decryptSecret(raw.clientSecret).value,
      accessToken: this._decryptSecret(raw.accessToken).value,
      refreshToken: this._decryptSecret(raw.refreshToken).value,
      expiresAt: Number(raw.expiresAt) || 0,
      athleteName: raw.athleteName || '',
    };
  }

  saveStravaAuth(partial = {}) {
    const { data: existingRaw } = readJsonSafe(this.stravaPath, {});
    const cur = this.loadStravaAuth();
    const merged = { ...cur, ...partial };
    const toDisk = {
      webConnected: Boolean(merged.webConnected),
      clientId: merged.clientId || '',
      clientSecret:
        'clientSecret' in partial
          ? this._encryptSecret(merged.clientSecret)
          : existingRaw?.clientSecret || {},
      accessToken:
        'accessToken' in partial
          ? this._encryptSecret(merged.accessToken)
          : existingRaw?.accessToken || {},
      refreshToken:
        'refreshToken' in partial
          ? this._encryptSecret(merged.refreshToken)
          : existingRaw?.refreshToken || {},
      expiresAt: Number(merged.expiresAt) || 0,
      athleteName: merged.athleteName || '',
    };
    writeJsonAtomic(this.stravaPath, toDisk);
    return merged;
  }

  clearStravaAuth() {
    if (fs.existsSync(this.stravaPath)) {
      fs.unlinkSync(this.stravaPath);
    }
  }

  /* ---------- Standalone Custom & Imported ZWO Workouts ---------- */
  loadCustomWorkouts() {
    const { data: list } = readJsonSafe(this.customWorkoutsPath, []);
    return Array.isArray(list) ? list : [];
  }

  saveCustomWorkout(workout) {
    const list = this.loadCustomWorkouts().filter((w) => w.id !== workout.id);
    list.unshift(workout);
    writeJsonAtomic(this.customWorkoutsPath, list);
    return list;
  }

  deleteCustomWorkout(workoutId) {
    const list = this.loadCustomWorkouts().filter((w) => w.id !== workoutId);
    writeJsonAtomic(this.customWorkoutsPath, list);
    return list;
  }

  /* ---------- Local Ride History & Full Per-Ride Payloads (#40, #41) ---------- */
  loadRideHistory() {
    const { data: list, corrupted } = readJsonSafe(this.historyPath, []);
    if (corrupted) {
      this.warnings.push('Passhistoriken (ride-history.json) var skadad och säkerhetskopierades.');
    }
    return Array.isArray(list) ? list : [];
  }

  appendRideHistory(entry) {
    const list = this.loadRideHistory();
    const existingIdx = entry?.id ? list.findIndex((item) => item.id === entry.id) : -1;
    const prev = existingIdx >= 0 ? list[existingIdx] : {};
    const filtered = existingIdx >= 0 ? list.filter((item) => item.id !== entry.id) : list;

    filtered.unshift({
      ...prev,
      ...entry,
      savedAtIso: new Date().toISOString(),
    });
    writeJsonAtomic(this.historyPath, filtered);
    return filtered;
  }

  updateRideUploadStatus(rideId, uploadsPatch = {}) {
    const cleanId = assertValidRideId(rideId);
    const list = this.loadRideHistory();
    const updated = list.map((item) =>
      item.id === cleanId
        ? { ...item, uploads: { ...(item.uploads || {}), ...uploadsPatch } }
        : item
    );
    writeJsonAtomic(this.historyPath, updated);
    return updated;
  }

  saveCompletedRide(ridePayload) {
    const cleanId = assertValidRideId(ridePayload?.id);
    const targetPath = path.join(this.ridesDir, `${cleanId}.json`);
    writeJsonAtomic(targetPath, {
      id: cleanId,
      workoutTitle: ridePayload.workoutTitle || 'Trainerpass',
      startedAtIso: ridePayload.startedAtIso || new Date().toISOString(),
      rideSource: ridePayload.rideSource || 'hardware',
      summary: ridePayload.summary || {},
      samples: Array.isArray(ridePayload.samples) ? ridePayload.samples : [],
    });
    return cleanId;
  }

  loadCompletedRide(rideId) {
    const cleanId = assertValidRideId(rideId);
    const targetPath = path.join(this.ridesDir, `${cleanId}.json`);
    const { data } = readJsonSafe(targetPath, null);
    return data && typeof data === 'object' ? data : null;
  }

  /* ---------- Isolated Per-Ride Crash-Recovery Checkpoints (#12, #46) ---------- */
  saveActiveRideCheckpoint(checkpoint) {
    const rideId = sanitizeCheckpointId(checkpoint?.rideId || checkpoint?.workoutId || 'default');
    const targetPath = path.join(this.checkpointsDir, `active-ride-${rideId}.json`);
    writeJsonAtomic(targetPath, {
      ...checkpoint,
      rideId,
      updatedAtIso: new Date().toISOString(),
    });
    return rideId;
  }

  listActiveRideCheckpoints() {
    const results = [];
    if (fs.existsSync(this.checkpointsDir)) {
      const files = fs
        .readdirSync(this.checkpointsDir)
        .filter((f) => f.startsWith('active-ride-') && f.endsWith('.json'));
      for (const f of files) {
        try {
          const { data } = readJsonSafe(path.join(this.checkpointsDir, f), null);
          if (data && typeof data === 'object') results.push(data);
        } catch {
          // ignore locked/inaccessible checkpoint
        }
      }
    }
    if (fs.existsSync(this.activeRidePath)) {
      try {
        const { data } = readJsonSafe(this.activeRidePath, null);
        if (data && typeof data === 'object') results.push(data);
      } catch {
        // ignore
      }
    }
    return results.sort((a, b) =>
      String(b.updatedAtIso || '').localeCompare(String(a.updatedAtIso || ''))
    );
  }

  loadActiveRideCheckpoint(rideId = null) {
    if (rideId) {
      const clean = sanitizeCheckpointId(rideId);
      const { data } = readJsonSafe(
        path.join(this.checkpointsDir, `active-ride-${clean}.json`),
        null
      );
      return data && typeof data === 'object' ? data : null;
    }
    return this.listActiveRideCheckpoints()[0] || null;
  }

  clearActiveRideCheckpoint(rideId = null) {
    if (rideId) {
      const clean = sanitizeCheckpointId(rideId);
      const p = path.join(this.checkpointsDir, `active-ride-${clean}.json`);
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (fs.existsSync(this.checkpointsDir)) {
      for (const f of fs.readdirSync(this.checkpointsDir)) {
        if (f.startsWith('active-ride-') && f.endsWith('.json')) {
          try {
            fs.unlinkSync(path.join(this.checkpointsDir, f));
          } catch {
            // ignore
          }
        }
      }
    }
    if (fs.existsSync(this.activeRidePath)) {
      try {
        fs.unlinkSync(this.activeRidePath);
      } catch {
        // ignore
      }
    }
  }
}
