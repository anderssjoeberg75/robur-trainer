import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppStorage } from './storage.js';
import { sanitizeSettingsPatch, safeBaseUrl } from './ipc-security.js';
import { RoburAuthService } from '../core/robur-auth-service.js';
import { RoburFormaClient } from '../core/robur-api-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = path.resolve(__dirname, '..', 'renderer');
const CORE_DIR = path.resolve(__dirname, '..', 'core');
const ROBUR_ORIGIN = 'https://app.roburformaai.app';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

function defaultUserDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    const newDir = path.join(
      process.env.APPDATA,
      'RoburIndoorCycling',
      'robur-indoor-cycling-data'
    );
    const legacyDir = path.join(
      process.env.APPDATA,
      'RoburTrainer',
      'robur-trainer-data'
    );
    if (!fs.existsSync(newDir) && fs.existsSync(legacyDir)) return legacyDir;
    return newDir;
  }
  const newHome = path.join(os.homedir(), '.robur-indoor-cycling-data');
  const legacyHome = path.join(os.homedir(), '.robur-trainer-data');
  if (!fs.existsSync(newHome) && fs.existsSync(legacyHome)) return legacyHome;
  return newHome;
}

function readJsonBody(req, maxBytes = 5_242_880) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload för stor'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Ogiltig JSON-payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function safeResolveUnder(baseDir, relPath) {
  const target = path.resolve(baseDir, relPath);
  const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (target !== baseDir && !target.startsWith(normalizedBase)) {
    return null;
  }
  return target;
}

/**
 * Starts a loopback-only (127.0.0.1) PWA + Desktop Bridge server powered solely
 * by official signed `node.exe` so Windows 11 Smart App Control never blocks execution.
 */
export async function createLocalPwaServer({
  dataDir = defaultUserDataDir(),
  port = 0,
  host = '127.0.0.1',
} = {}) {
  const storage = new AppStorage({ baseDir: dataDir });
  const savedSession = storage.loadRoburSession();
  const roburAuth = new RoburAuthService({
    origin: ROBUR_ORIGIN,
    sessionCookie: savedSession.sessionCookie,
  });

  const getPublicRoburAuthStatus = () => {
    const rs = storage.loadRoburSession();
    const s = storage.loadSettings();
    const loggedIn = Boolean(rs.sessionCookie || s.apiKey);
    return {
      loggedIn,
      email: loggedIn ? rs.email || (s.apiKey ? 'Anslutet konto' : '') : '',
      rememberedEmail: rs.email || '',
      autoUpload: rs.autoUpload !== false,
    };
  };

  const buildRoburClient = () => {
    const rs = storage.loadRoburSession();
    const s = storage.loadSettings();
    return new RoburFormaClient({
      apiKey: s.apiKey || '',
      sessionCookie: rs.sessionCookie || '',
      baseUrl: safeBaseUrl(s.baseUrl),
    });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${host}`);
      const pathname = decodeURIComponent(parsedUrl.pathname);

      // 1. Local Bridge API (/api/bridge/*) — protected by custom anti-CSRF header
      if (pathname.startsWith('/api/bridge/')) {
        if (req.headers['x-robur-bridge'] !== '1') {
          sendJson(res, 403, { error: 'Otillåtet anrop (saknar X-Robur-Bridge).' });
          return;
        }

        if (pathname === '/api/bridge/status' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, mode: 'local-signed-node' });
          return;
        }

        if (pathname === '/api/bridge/settings' && req.method === 'GET') {
          const s = storage.loadSettings();
          sendJson(res, 200, {
            ...s,
            baseUrl: safeBaseUrl(s.baseUrl),
            apiKey: undefined,
            storageWarnings: storage.consumeWarnings(),
            ...getPublicRoburAuthStatus(),
          });
          return;
        }

        if (pathname === '/api/bridge/settings' && req.method === 'POST') {
          const partial = await readJsonBody(req);
          const current = storage.loadSettings();
          const cleanPatch = sanitizeSettingsPatch(partial, current);
          delete cleanPatch.apiKey;
          const saved = storage.saveSettings(cleanPatch);
          sendJson(res, 200, {
            ...saved,
            baseUrl: safeBaseUrl(saved.baseUrl),
            apiKey: undefined,
            ...getPublicRoburAuthStatus(),
          });
          return;
        }

        if (pathname === '/api/bridge/workouts' && req.method === 'GET') {
          sendJson(res, 200, storage.loadCustomWorkouts());
          return;
        }

        if (pathname === '/api/bridge/workouts' && req.method === 'POST') {
          const wo = await readJsonBody(req);
          sendJson(res, 200, storage.saveCustomWorkout(wo));
          return;
        }

        if (pathname.startsWith('/api/bridge/workouts/') && req.method === 'DELETE') {
          const id = pathname.slice('/api/bridge/workouts/'.length);
          sendJson(res, 200, storage.deleteCustomWorkout(id));
          return;
        }

        if (pathname === '/api/bridge/history' && req.method === 'GET') {
          sendJson(res, 200, storage.loadRideHistory());
          return;
        }

        if (pathname === '/api/bridge/history' && req.method === 'POST') {
          const entry = await readJsonBody(req);
          sendJson(res, 200, storage.appendRideHistory(entry));
          return;
        }

        if (
          pathname.startsWith('/api/bridge/history/') &&
          pathname.endsWith('/uploads') &&
          req.method === 'POST'
        ) {
          const rideId = pathname.slice(
            '/api/bridge/history/'.length,
            -'/uploads'.length
          );
          const uploads = await readJsonBody(req);
          sendJson(res, 200, storage.updateRideUploadStatus(rideId, uploads));
          return;
        }

        if (pathname === '/api/bridge/rides' && req.method === 'POST') {
          const ridePayload = await readJsonBody(req);
          sendJson(res, 200, storage.saveCompletedRide(ridePayload));
          return;
        }

        if (pathname.startsWith('/api/bridge/rides/') && req.method === 'GET') {
          const rideId = pathname.slice('/api/bridge/rides/'.length);
          sendJson(res, 200, storage.loadCompletedRide(rideId));
          return;
        }

        if (pathname === '/api/bridge/checkpoint' && req.method === 'GET') {
          const rideId = parsedUrl.searchParams.get('rideId') || null;
          sendJson(res, 200, storage.loadActiveRideCheckpoint(rideId));
          return;
        }

        if (pathname === '/api/bridge/checkpoint' && req.method === 'POST') {
          const cp = await readJsonBody(req);
          storage.saveActiveRideCheckpoint(cp);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/bridge/checkpoint' && req.method === 'DELETE') {
          const rideId = parsedUrl.searchParams.get('rideId') || null;
          storage.clearActiveRideCheckpoint(rideId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/bridge/robur/status' && req.method === 'GET') {
          sendJson(res, 200, getPublicRoburAuthStatus());
          return;
        }

        if (pathname === '/api/bridge/robur/login' && req.method === 'POST') {
          const { email, password, keepSignedIn = true } = await readJsonBody(req);
          const s = storage.loadSettings();
          const loginRes = await roburAuth.login({
            email,
            password,
            fallbackFtp: s.ftpWatts,
            fallbackProfile: s,
          });
          if (loginRes.status === 'mfa_required') {
            sendJson(res, 200, loginRes);
            return;
          }
          let persistentApiKey = '';
          if (keepSignedIn !== false) {
            const minted = await roburAuth.mintPersistentApiKey({
              currentPassword: password,
            });
            persistentApiKey = minted?.apiKey || '';
          }
          storage.saveRoburSession({
            email: loginRes.email,
            sessionCookie: loginRes.sessionCookie,
          });
          storage.saveSettings({
            ...sanitizeSettingsPatch(loginRes.athlete, s),
            apiKey: persistentApiKey,
          });
          sendJson(res, 200, {
            status: 'authenticated',
            ...getPublicRoburAuthStatus(),
            athlete: loginRes.athlete,
          });
          return;
        }

        if (pathname === '/api/bridge/robur/verify-mfa' && req.method === 'POST') {
          const { mfaChallengeId, code } = await readJsonBody(req);
          const s = storage.loadSettings();
          const mfaRes = await roburAuth.verifyMfa({
            mfaChallengeId,
            code,
            fallbackFtp: s.ftpWatts,
            fallbackProfile: s,
          });
          storage.saveRoburSession({
            email: mfaRes.email,
            sessionCookie: mfaRes.sessionCookie,
          });
          storage.saveSettings({
            ...sanitizeSettingsPatch(mfaRes.athlete, s),
            apiKey: '',
          });
          sendJson(res, 200, {
            status: 'authenticated',
            ...getPublicRoburAuthStatus(),
            athlete: mfaRes.athlete,
          });
          return;
        }

        if (pathname === '/api/bridge/robur/auto-upload' && req.method === 'POST') {
          const { autoUpload } = await readJsonBody(req);
          storage.saveRoburSession({ autoUpload: Boolean(autoUpload) });
          sendJson(res, 200, getPublicRoburAuthStatus());
          return;
        }

        if (pathname === '/api/bridge/robur/logout' && req.method === 'POST') {
          const prevEmail = storage.loadRoburSession().email || '';
          await roburAuth.logout();
          storage.clearRoburSession();
          if (prevEmail) {
            storage.saveRoburSession({ email: prevEmail, sessionCookie: '' });
          }
          storage.saveSettings({ apiKey: '', customHrZones: null });
          sendJson(res, 200, getPublicRoburAuthStatus());
          return;
        }

        if (pathname === '/api/bridge/robur/sync' && req.method === 'POST') {
          const { days = 14 } = await readJsonBody(req);
          const s = storage.loadSettings();
          const client = buildRoburClient();
          const bundle = await client.syncAthleteAndWorkouts({
            days,
            fallbackFtp: s.ftpWatts,
            fallbackProfile: s,
          });
          storage.saveSettings(
            sanitizeSettingsPatch(
              {
                ftpWatts: bundle.athlete.ftpWatts,
                weightKg: bundle.athlete.weightKg,
                maxHr: bundle.athlete.maxHr,
                restingHr: bundle.athlete.restingHr,
                customHrZones: bundle.hasRemoteHrZones ? bundle.hrZones : null,
              },
              s
            )
          );
          sendJson(res, 200, bundle);
          return;
        }

        if (pathname === '/api/bridge/robur/upload' && req.method === 'POST') {
          const payload = await readJsonBody(req);
          const client = buildRoburClient();
          const out = await client.uploadCompletedWorkout(payload);
          sendJson(res, 200, out);
          return;
        }

        sendJson(res, 404, { error: 'Okänd endpoint' });
        return;
      }

      // 2. Static PWA & Core ES Module serving
      let filePath = null;
      let isRendererJs = false;
      if (pathname.startsWith('/core/')) {
        filePath = safeResolveUnder(CORE_DIR, pathname.slice('/core/'.length));
      } else {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        filePath = safeResolveUnder(RENDERER_DIR, rel);
        isRendererJs = Boolean(filePath && filePath.endsWith('.js'));
      }

      if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';

      if (isRendererJs) {
        const rewritten = fs
          .readFileSync(filePath, 'utf8')
          .replace(/from\s+['"]\.\.\/core\//g, "from './core/");
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
        res.end(rewritten, 'utf8');
        return;
      }

      if (path.basename(filePath) === 'index.html') {
        const html = fs
          .readFileSync(filePath, 'utf8')
          .replace(
            "connect-src 'self';",
            "connect-src 'self' https://app.roburformaai.app https://www.strava.com;"
          );
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
        res.end(html, 'utf8');
        return;
      }

      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(filePath));
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Serverfel' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
