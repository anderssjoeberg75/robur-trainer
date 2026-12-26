/** Graphics settings for the 3D world. They belong to the computer, not to the athlete profile. */
import { DEFAULT_ROUTE_ID, ROUTE_PRESETS } from './nordmarken-route.js';

export const QUALITY_LEVELS = ['low', 'medium', 'high'];

/** First-time choice from the graphics card name that the browser reports. */
export function defaultGraphics(rendererName) {
  const name = String(rendererName || '');
  if (!name || /swiftshader|llvmpipe|softpipe|basic render|software/i.test(name)) {
    return { enabled: false, quality: 'low' };
  }
  const separateCard = /geforce|nvidia|quadro|\brtx\b|\bgtx\b|radeon.*\b(rx|pro|vii)\b|\barc\b.*\b[ab]\d{3}/i;
  return { enabled: true, quality: separateCard.test(name) ? 'high' : 'low' };
}

export function sanitizeWorldSettings(stored, fallback) {
  const s = stored && typeof stored === 'object' ? stored : {};
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : fallback.enabled,
    quality: QUALITY_LEVELS.includes(s.quality) ? s.quality : fallback.quality,
    routeId: ROUTE_PRESETS.some((p) => p.id === s.routeId) ? s.routeId : DEFAULT_ROUTE_ID,
  };
}
