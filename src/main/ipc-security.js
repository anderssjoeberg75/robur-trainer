import { isValidHrZones } from '../core/workout-parser.js';

const ALLOWED_SETTING_KEYS = new Set([
  'ftpWatts',
  'weightKg',
  'maxHr',
  'maxHrSource',
  'restingHr',
  'useSimulator',
  'customHrZones',
  'apiKey',
]);

export const MAX_HR_SOURCES = new Set(['default', 'user', 'remote']);

export const DEFAULT_ROBUR_BASE_URL = 'https://app.roburformaai.app/api/v1/external';

export function sameFileUrl(a, b) {
  try {
    const norm = (raw) => {
      const u = new URL(String(raw || ''));
      if (u.protocol !== 'file:') return null;
      const decodedPath = decodeURIComponent(u.pathname)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
      return `${u.host.toLowerCase()}${decodedPath.toLowerCase()}`;
    };
    const left = norm(a);
    return left !== null && left === norm(b);
  } catch {
    return false;
  }
}

export function assertTrustedIpcSender(evt, expectedAppUrl) {
  const rawUrl = evt?.senderFrame?.url || '';
  if (!sameFileUrl(rawUrl, expectedAppUrl)) {
    throw new Error('Otillåten IPC-avsändare');
  }
}

export function safeBaseUrl(rawUrl, fallback = DEFAULT_ROBUR_BASE_URL) {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' && parsed.hostname === 'app.roburformaai.app') {
      return rawUrl.replace(/\/+$/, '');
    }
  } catch {
    // invalid URL
  }
  return fallback;
}

export function isSafeExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function assertMaxFileBytes(sizeBytes, maxBytes = 1_048_576) {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || sizeBytes > maxBytes) {
    const mb = Math.round((maxBytes / 1_048_576) * 10) / 10;
    throw new Error(`Filen är för stor (max ${mb} MB tillåtet).`);
  }
}

function clampNum(val, min, max, fallback) {
  if (val === null || val === '' || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeSettingsPatch(partial = {}, current = {}) {
  const out = {};
  for (const [key, val] of Object.entries(partial || {})) {
    if (!ALLOWED_SETTING_KEYS.has(key)) continue;
    out[key] = val;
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
  if ('maxHrSource' in out && !MAX_HR_SOURCES.has(out.maxHrSource)) {
    delete out.maxHrSource;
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
