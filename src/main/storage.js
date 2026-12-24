import fs from 'node:fs';
import path from 'node:path';

/**
 * Local desktop storage for standalone athlete profile, DPAPI-encrypted
 * RoburformaAI & Strava OAuth credentials, custom standalone workouts,
 * and completed session history.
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
    fs.mkdirSync(baseDir, { recursive: true });
  }

  _encryptSecret(plain) {
    if (!plain) return {};
    if (this.cipher?.isEncryptionAvailable?.()) {
      return { enc: this.cipher.encryptString(plain).toString('base64') };
    }
    return { plain };
  }

  _decryptSecret(wrapper) {
    if (!wrapper) return '';
    if (wrapper.enc && this.cipher?.isEncryptionAvailable?.()) {
      return this.cipher.decryptString(Buffer.from(wrapper.enc, 'base64'));
    }
    return wrapper.plain || '';
  }

  loadSettings() {
    const defaults = {
      ftpWatts: 200,
      weightKg: 78,
      maxHr: 186,
      restingHr: 55,
      apiKey: '',
      baseUrl: 'https://app.roburformaai.app/api/v1/external',
      useSimulator: false,
    };

    if (!fs.existsSync(this.settingsPath)) return defaults;

    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
      let apiKey = '';
      if (raw.encryptedApiKeyBase64 && this.cipher?.isEncryptionAvailable?.()) {
        const buf = Buffer.from(raw.encryptedApiKeyBase64, 'base64');
        apiKey = this.cipher.decryptString(buf);
      } else if (raw.apiKeyPlainFallback) {
        apiKey = raw.apiKeyPlainFallback;
      }

      return {
        ...defaults,
        ftpWatts: Number(raw.ftpWatts) || defaults.ftpWatts,
        weightKg: Number(raw.weightKg) || defaults.weightKg,
        maxHr: Number(raw.maxHr) || defaults.maxHr,
        restingHr: Number(raw.restingHr) || defaults.restingHr,
        baseUrl: raw.baseUrl || defaults.baseUrl,
        useSimulator: Boolean(raw.useSimulator),
        apiKey,
      };
    } catch {
      return defaults;
    }
  }

  saveSettings(next) {
    const current = this.loadSettings();
    const merged = { ...current, ...next };
    const toDisk = {
      ftpWatts: merged.ftpWatts,
      weightKg: merged.weightKg,
      maxHr: merged.maxHr,
      restingHr: merged.restingHr,
      baseUrl: merged.baseUrl,
      useSimulator: Boolean(merged.useSimulator),
    };

    if (merged.apiKey) {
      if (this.cipher?.isEncryptionAvailable?.()) {
        toDisk.encryptedApiKeyBase64 = this.cipher
          .encryptString(merged.apiKey)
          .toString('base64');
      } else {
        toDisk.apiKeyPlainFallback = merged.apiKey;
      }
    }

    fs.writeFileSync(this.settingsPath, JSON.stringify(toDisk, null, 2), 'utf8');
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
    if (!fs.existsSync(this.roburSessionPath)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(this.roburSessionPath, 'utf8'));
      return {
        email: raw.email || '',
        sessionCookie: this._decryptSecret(raw.sessionCookie),
        autoProvisionedKey: this._decryptSecret(raw.autoProvisionedKey),
        autoUpload: raw.autoUpload !== false,
      };
    } catch {
      return empty;
    }
  }

  saveRoburSession(partial) {
    const cur = this.loadRoburSession();
    const merged = { ...cur, ...partial };
    const toDisk = {
      email: merged.email || '',
      sessionCookie: this._encryptSecret(merged.sessionCookie),
      autoProvisionedKey: this._encryptSecret(merged.autoProvisionedKey),
      autoUpload: merged.autoUpload !== false,
    };
    fs.writeFileSync(this.roburSessionPath, JSON.stringify(toDisk, null, 2), 'utf8');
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
    if (!fs.existsSync(this.stravaPath)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stravaPath, 'utf8'));
      return {
        webConnected: Boolean(raw.webConnected),
        clientId: raw.clientId || '',
        clientSecret: this._decryptSecret(raw.clientSecret),
        accessToken: this._decryptSecret(raw.accessToken),
        refreshToken: this._decryptSecret(raw.refreshToken),
        expiresAt: Number(raw.expiresAt) || 0,
        athleteName: raw.athleteName || '',
      };
    } catch {
      return empty;
    }
  }

  saveStravaAuth(partial) {
    const cur = this.loadStravaAuth();
    const merged = { ...cur, ...partial };
    const toDisk = {
      webConnected: Boolean(merged.webConnected),
      clientId: merged.clientId || '',
      clientSecret: this._encryptSecret(merged.clientSecret),
      accessToken: this._encryptSecret(merged.accessToken),
      refreshToken: this._encryptSecret(merged.refreshToken),
      expiresAt: Number(merged.expiresAt) || 0,
      athleteName: merged.athleteName || '',
    };
    fs.writeFileSync(this.stravaPath, JSON.stringify(toDisk, null, 2), 'utf8');
    return merged;
  }

  clearStravaAuth() {
    if (fs.existsSync(this.stravaPath)) {
      fs.unlinkSync(this.stravaPath);
    }
  }

  /* ---------- Standalone Custom Workouts ---------- */
  loadCustomWorkouts() {
    if (!fs.existsSync(this.customWorkoutsPath)) return [];
    try {
      const list = JSON.parse(fs.readFileSync(this.customWorkoutsPath, 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  saveCustomWorkout(workout) {
    const list = this.loadCustomWorkouts().filter((w) => w.id !== workout.id);
    list.unshift(workout);
    fs.writeFileSync(this.customWorkoutsPath, JSON.stringify(list, null, 2), 'utf8');
    return list;
  }

  deleteCustomWorkout(workoutId) {
    const list = this.loadCustomWorkouts().filter((w) => w.id !== workoutId);
    fs.writeFileSync(this.customWorkoutsPath, JSON.stringify(list, null, 2), 'utf8');
    return list;
  }

  /* ---------- Local Ride History ---------- */
  loadRideHistory() {
    if (!fs.existsSync(this.historyPath)) return [];
    try {
      const list = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  appendRideHistory(entry) {
    const list = this.loadRideHistory();
    list.unshift({
      ...entry,
      savedAtIso: new Date().toISOString(),
    });
    const trimmed = list.slice(0, 100);
    fs.writeFileSync(this.historyPath, JSON.stringify(trimmed, null, 2), 'utf8');
    return trimmed;
  }
}
