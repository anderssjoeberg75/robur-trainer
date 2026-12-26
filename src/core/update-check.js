/** Compares two x.y.z versions; anything unparsable is never "newer". */
export function isNewerVersion(candidate, current) {
  const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim())?.slice(1).map(Number);
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

const LATEST_RELEASE_API =
  'https://api.github.com/repos/anderssjoeberg75/RoburIndoorCycling/releases/latest';
export const RELEASES_PAGE =
  'https://github.com/anderssjoeberg75/RoburIndoorCycling/releases/latest';

/** Returns { version } when a newer release exists, otherwise null. Never throws. */
export async function findNewerRelease(currentVersion, fetchFn = globalThis.fetch) {
  try {
    const res = await fetchFn(LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'RoburIndoorCycling' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const tag = (await res.json())?.tag_name;
    return isNewerVersion(tag, currentVersion) ? { version: String(tag).replace(/^v/, '') } : null;
  } catch {
    return null;
  }
}
