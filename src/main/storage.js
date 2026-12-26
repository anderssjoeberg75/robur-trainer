import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROBUR_BASE_URL, MAX_HR_SOURCES, safeBaseUrl } from './ipc-security.js';
import { isValidHrZones } from '../core/workout-parser.js';
import { localDateString } from '../core/format.js';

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

function unlinkWithRetry(filePath, maxAttempts = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code === 'ENOENT') return;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(15 * attempt);
    }
  }
  throw lastErr;
}

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function isValidStoredWorkout(w) {
  return Boolean(
    w &&
      typeof w === 'object' &&
      typeof w.id === 'string' &&
      w.id.trim().length > 0 &&
      isFiniteNum(w.totalDurationSec) &&
      Array.isArray(w.blocks) &&
      w.blocks.length > 0 &&
      w.blocks.length <= 1000 &&
      w.blocks.every(
        (b) =>
          b &&
          typeof b === 'object' &&
          isFiniteNum(b.durationSec) &&
          isFiniteNum(b.startSec) &&
          isFiniteNum(b.endSec) &&
          (b.freeRide ||
            (isFiniteNum(b.powerStartPct) &&
              isFiniteNum(b.powerEndPct) &&
              b.powerStartPct <= 2.5 &&
              b.powerEndPct <= 2.5))
      )
  );
}

function legacyRideId(data) {
  const startMs = Date.parse(data?.startedAtIso);
  return data?.rideId || `ride-${Number.isFinite(startMs) ? startMs : 0}`;
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    removeQuietly(tmpPath); // Never leave half-written copies behind (#75)
    throw err;
  }
}

function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore
  }
}

function historyEntryFromRide(ride) {
  const s = ride.summary || {};
  const started = new Date(ride.startedAtIso);
  return {
    id: ride.id,
    rideSource: ride.rideSource === 'simulator' ? 'simulator' : 'hardware',
    title: String(ride.workoutTitle || 'Trainerpass'),
    date: localDateString(started),
    durationSec: Number(s.durationSec) || 0,
    avgPowerWatts: Number(s.avgPowerWatts) || 0,
    normalizedPowerWatts: Number(s.normalizedPowerWatts) || 0,
    tss: Number(s.tss) || 0,
    avgHrBpm: Number(s.avgHrBpm) || null,
    // Upload status is lost with the history file, so never resend these automatically
    uploads: { robur: 'unknown', strava: 'unknown' },
  };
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

    // Remove temporary files left by an earlier crash (#75)
    for (const dir of [baseDir, this.ridesDir, this.checkpointsDir]) {
      for (const f of fs.readdirSync(dir)) {
        if (/\.json\.tmp-\d+-\d+-[0-9a-f]+$/.test(f)) removeQuietly(path.join(dir, f));
      }
    }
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
      maxHrSource: 'default',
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
      // Files from before v1.6 lack a source: anything but the default was set on purpose (#67)
      maxHrSource: MAX_HR_SOURCES.has(raw.maxHrSource)
        ? raw.maxHrSource
        : raw.maxHr && Number(raw.maxHr) !== defaults.maxHr
          ? 'user'
          : 'default',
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
      maxHrSource: merged.maxHrSource,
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
    unlinkWithRetry(this.roburSessionPath);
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
    unlinkWithRetry(this.stravaPath);
  }

  /* ---------- Standalone Custom & Imported ZWO Workouts ---------- */
  loadCustomWorkouts() {
    const { data: list, corrupted } = readJsonSafe(this.customWorkoutsPath, []);
    if (corrupted) {
      this.warnings.push('Filen med egna pass (custom-workouts.json) var skadad och säkerhetskopierades.');
    }
    if (!Array.isArray(list)) return [];
    const valid = list.filter(isValidStoredWorkout);
    if (valid.length < list.length) {
      try {
        if (fs.existsSync(this.customWorkoutsPath)) {
          fs.copyFileSync(
            this.customWorkoutsPath,
            `${this.customWorkoutsPath}.corrupt-${Date.now()}`
          );
        }
      } catch {
        // ignore backup copy failure
      }
      this.warnings.push(
        'Ett eller flera egna pass hade ogiltigt format och hoppades över (en säkerhetskopia sparades).'
      );
    }
    return valid;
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

  /* ---------- Local Ride History & Full Per-Ride Payloads (#40, #41, #109) ---------- */
  loadRideHistory() {
    const { data: list, corrupted } = readJsonSafe(this.historyPath, null);
    if (corrupted) {
      this.warnings.push(
        'Passhistoriken (ride-history.json) var skadad och säkerhetskopierades. Den byggdes upp igen från dina sparade pass.'
      );
      return this.rebuildRideHistory();
    }
    if (Array.isArray(list)) return list;
    if (list !== null) {
      try {
        if (fs.existsSync(this.historyPath)) {
          fs.copyFileSync(this.historyPath, `${this.historyPath}.corrupt-${Date.now()}`);
        }
      } catch {
        // ignore backup failure
      }
      this.warnings.push(
        'Passhistoriken hade fel format och byggdes upp igen från dina sparade pass.'
      );
    }
    return fs.readdirSync(this.ridesDir).some((f) => /^ride-\d+\.json$/.test(f))
      ? this.rebuildRideHistory()
      : [];
  }

  /** Adds a history row for every saved ride file that the history does not list. */
  rebuildRideHistory() {
    const { data } = readJsonSafe(this.historyPath, []);
    const list = Array.isArray(data) ? data : [];
    const known = new Set(list.map((item) => item?.id));
    for (const f of fs.readdirSync(this.ridesDir)) {
      const id = /^(ride-\d+)\.json$/.exec(f)?.[1];
      if (!id || known.has(id)) continue;
      const ride = this.loadCompletedRide(id);
      if (ride) list.push(historyEntryFromRide({ ...ride, id }));
    }
    list.sort((a, b) => Number(b.id?.slice(5) || 0) - Number(a.id?.slice(5) || 0));
    writeJsonAtomic(this.historyPath, list);
    return list;
  }

  deleteRide(rideId) {
    const cleanId = assertValidRideId(rideId);
    const updated = this.loadRideHistory().filter((item) => item.id !== cleanId);
    fs.rmSync(path.join(this.ridesDir, `${cleanId}.json`), { force: true });
    writeJsonAtomic(this.historyPath, updated);
    return updated;
  }

  /** Copies rides, history and custom workouts (never logins) into a new folder. */
  backupTo(parentDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(parentDir, `RoburIndoorCycling-backup-${stamp}`);
    fs.mkdirSync(target); // Fails if it exists, so an older backup is never overwritten
    fs.cpSync(this.ridesDir, path.join(target, 'rides'), {
      recursive: true,
      filter: (src) => src === this.ridesDir || /ride-\d+\.json$/.test(src),
    });
    for (const p of [this.historyPath, this.customWorkoutsPath]) {
      if (fs.existsSync(p)) fs.copyFileSync(p, path.join(target, path.basename(p)));
    }
    return target;
  }

  /** Merges a backup folder into the current data. Existing rides and workouts are kept. */
  restoreFrom(sourceDir) {
    const readBackup = (p) => {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {
        return null;
      }
    };
    const srcRides = path.join(sourceDir, 'rides');
    if (!fs.existsSync(srcRides)) {
      throw new Error('Mappen är inte en säkerhetskopia från RoburIndoorCycling (undermappen "rides" saknas).');
    }

    let restored = 0;
    for (const f of fs.readdirSync(srcRides)) {
      const id = /^(ride-\d+)\.json$/.exec(f)?.[1];
      if (!id || fs.existsSync(path.join(this.ridesDir, f))) continue;
      const ride = readBackup(path.join(srcRides, f));
      if (!ride || typeof ride !== 'object') continue;
      this.saveCompletedRide({ ...ride, id });
      restored += 1;
    }

    const backupHistory = readBackup(path.join(sourceDir, 'ride-history.json'));
    if (Array.isArray(backupHistory)) {
      const list = this.loadRideHistory();
      const known = new Set(list.map((item) => item.id));
      const settled = (s) => (['queued', 'error', 'pending'].includes(s) ? 'unknown' : s);
      const extra = backupHistory
        .filter((item) => /^ride-\d+$/.test(String(item?.id || '')) && !known.has(item.id))
        .map((item) => ({
          ...item,
          uploads: {
            ...(item.uploads || {}),
            robur: settled(item.uploads?.robur),
            strava: settled(item.uploads?.strava),
          },
        }));
      writeJsonAtomic(this.historyPath, [...list, ...extra]);
    }
    this.rebuildRideHistory();

    const backupWorkouts = readBackup(path.join(sourceDir, 'custom-workouts.json'));
    if (Array.isArray(backupWorkouts)) {
      const mine = this.loadCustomWorkouts();
      const known = new Set(mine.map((w) => w.id));
      const extra = backupWorkouts.filter(
        (w) => isValidStoredWorkout(w) && !known.has(w.id)
      );
      writeJsonAtomic(this.customWorkoutsPath, [...mine, ...extra]);
    }
    return { restored };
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
    const { data, corrupted } = readJsonSafe(targetPath, null);
    if (corrupted) this.warnings.push(`Passfilen ${cleanId}.json var skadad och säkerhetskopierades.`);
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
        // Same ID as the restored session will use, so save/discard can clear the file (#76)
        if (data && typeof data === 'object') {
          results.push({ ...data, rideId: legacyRideId(data) });
        }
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
    // An empty checkpoint must not hide an older one with recorded data (#76)
    const hasData = (cp) => Array.isArray(cp.samples) && cp.samples.length > 0;
    const all = this.listActiveRideCheckpoints();
    for (const cp of all) {
      if (!hasData(cp) && cp.rideId) this.clearActiveRideCheckpoint(cp.rideId);
    }
    return all.find(hasData) || null;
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
      // The file from older versions belongs to this ride (#76, #109)
      try {
        const { data: legacy } = readJsonSafe(this.activeRidePath, null);
        if (legacy && legacyRideId(legacy) === clean) {
          fs.unlinkSync(this.activeRidePath);
        }
      } catch {
        // ignore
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
