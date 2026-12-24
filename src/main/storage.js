import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROBUR_BASE_URL, safeBaseUrl } from './ipc-security.js';

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return { data: fallback, corrupted: false };
  try {
    return {
      data: JSON.parse(fs.readFileSync(filePath, 'utf8')),
      corrupted: false,
    };
  } catch {
    try {
      fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      // ignore rename failure
    }
    return { data: fallback, corrupted: true };
  }
}

/**
 * Atomic, corruption-resilient local desktop storage for standalone athlete profile,
 * DPAPI-encrypted RoburformaAI & Strava credentials, custom workouts, crash-recovery
 * checkpoints, and completed session history.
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
    this.warnings = [];
    fs.mkdirSync(baseDir, { recursive: true });
  }

  _encryptSecret(plain) {
    if (!plain) return {};
    if (this.cipher) {
      if (!this.cipher.isEncryptionAvailable?.()) {
        throw new Error('Windows DPAPI-kryptering är inte tillgänglig; vägrar spara hemlighet i klartext.');
      }
      return { enc: this.cipher.encryptString(plain).toString('base64') };
    }
    // Only reached in unit tests constructed with cipher: null
    return { plainTestOnly: plain };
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
    return { value: wrapper.plainTestOnly || '', failed: false };
  }

  loadSettings() {
    const defaults = {
      ftpWatts: 200,
      weightKg: 78,
      maxHr: 186,
      restingHr: 55,
      apiKey: '',
      baseUrl: DEFAULT_ROBUR_BASE_URL,
      useSimulator: false,
      decryptionWarning: false,
    };

    const { data: raw, corrupted } = readJsonSafe(this.settingsPath, null);
    if (corrupted) {
      this.warnings.push('settings.json var skadad och säkerhetskopierades.');
    }
    if (!raw || typeof raw !== 'object') return defaults;

    let apiKey = '';
    let decryptionWarning = false;
    if (raw.encryptedApiKeyBase64) {
      const dec = this._decryptSecret({ enc: raw.encryptedApiKeyBase64 });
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
      baseUrl: safeBaseUrl(merged.baseUrl, DEFAULT_ROBUR_BASE_URL),
      useSimulator: Boolean(merged.useSimulator),
    };

    if ('apiKey' in next) {
      if (next.apiKey) {
        const wrapped = this._encryptSecret(next.apiKey);
        if (wrapped.enc) toDisk.encryptedApiKeyBase64 = wrapped.enc;
        else if (wrapped.plainTestOnly) toDisk.apiKeyTestOnly = wrapped.plainTestOnly;
      }
      // If next.apiKey === '', intentionally clear stored key
    } else if (existingRaw?.encryptedApiKeyBase64) {
      // Preserve existing ciphertext even if temporary decryption failed!
      toDisk.encryptedApiKeyBase64 = existingRaw.encryptedApiKeyBase64;
    } else if (existingRaw?.apiKeyTestOnly && !this.cipher) {
      toDisk.apiKeyTestOnly = existingRaw.apiKeyTestOnly;
    }

    writeJsonAtomic(this.settingsPath, toDisk);
    return merged;
  }

  /* ---------- RoburformaAI Direct Login Session Storage ---------- */
  loadRoburSession() {
    const empty = {
      email: '',
      sessionCookie: '',
      autoProvisionedKey: '',
      autoUpload: true,
    };
    const { data: raw } = readJsonSafe(this.roburSessionPath, null);
    if (!raw || typeof raw !== 'object') return empty;
    return {
      email: raw.email || '',
      sessionCookie: this._decryptSecret(raw.sessionCookie).value,
      autoProvisionedKey: this._decryptSecret(raw.autoProvisionedKey).value,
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
      autoProvisionedKey:
        'autoProvisionedKey' in partial
          ? this._encryptSecret(merged.autoProvisionedKey)
          : existingRaw?.autoProvisionedKey || {},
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

  /* ---------- Local Ride History ---------- */
  loadRideHistory() {
    const { data: list, corrupted } = readJsonSafe(this.historyPath, []);
    if (corrupted) {
      this.warnings.push('ride-history.json var skadad och säkerhetskopierades.');
    }
    return Array.isArray(list) ? list : [];
  }

  appendRideHistory(entry) {
    const list = this.loadRideHistory();
    list.unshift({
      ...entry,
      savedAtIso: new Date().toISOString(),
    });
    const trimmed = list.slice(0, 100);
    writeJsonAtomic(this.historyPath, trimmed);
    return trimmed;
  }

  /* ---------- Active Ride Crash-Recovery Checkpoint (#12) ---------- */
  saveActiveRideCheckpoint(checkpoint) {
    writeJsonAtomic(this.activeRidePath, {
      ...checkpoint,
      updatedAtIso: new Date().toISOString(),
    });
  }

  loadActiveRideCheckpoint() {
    const { data } = readJsonSafe(this.activeRidePath, null);
    return data && typeof data === 'object' ? data : null;
  }

  clearActiveRideCheckpoint() {
    if (fs.existsSync(this.activeRidePath)) {
      try {
        fs.unlinkSync(this.activeRidePath);
      } catch {
        // ignore
      }
    }
  }
}
