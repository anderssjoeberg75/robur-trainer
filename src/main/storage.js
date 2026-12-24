import fs from 'node:fs';
import path from 'node:path';

/**
 * Local desktop storage for athlete settings, DPAPI-encrypted RoburformaAI API key,
 * and completed session history.
 */
export class AppStorage {
  constructor({ baseDir, cipher = null }) {
    this.baseDir = baseDir;
    this.cipher = cipher;
    this.settingsPath = path.join(baseDir, 'settings.json');
    this.historyPath = path.join(baseDir, 'ride-history.json');
    fs.mkdirSync(baseDir, { recursive: true });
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
