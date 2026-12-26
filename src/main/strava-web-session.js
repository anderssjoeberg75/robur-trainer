import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STRAVA_PARTITION = 'persist:strava';
const STRAVA_LOGIN_URL = 'https://www.strava.com/login';
const STRAVA_UPLOAD_SELECT_URL = 'https://www.strava.com/upload/select';

const ALLOWED_OAUTH_IDP_HOSTS = new Set([
  'accounts.google.com',
  'appleid.apple.com',
  'www.facebook.com',
  'm.facebook.com',
]);

export function isStravaHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'strava.com' || h.endsWith('.strava.com');
}

export function isAllowedAuthNavigationUrl(urlString, provider = 'strava') {
  try {
    const u = new URL(String(urlString || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (ALLOWED_OAUTH_IDP_HOSTS.has(host)) return true;
    if (provider === 'strava') return isStravaHostname(host);
    if (provider === 'robur') return host === 'app.roburformaai.app';
    return false;
  } catch {
    return false;
  }
}

export function isStravaAuthenticatedUrl(urlString) {
  try {
    const u = new URL(String(urlString || ''));
    if (u.protocol !== 'https:') return false;
    if (!isStravaHostname(u.hostname)) return false;
    const p = u.pathname.toLowerCase();
    if (
      p === '/' ||
      p.startsWith('/login') ||
      p.startsWith('/session') ||
      p.startsWith('/register') ||
      p.startsWith('/account_recovery') ||
      p.startsWith('/oauth')
    ) {
      return false;
    }
    return (
      p.startsWith('/dashboard') ||
      p.startsWith('/upload') ||
      p.startsWith('/athlete') ||
      p.startsWith('/activities') ||
      p.startsWith('/onboarding') ||
      p.startsWith('/clubs') ||
      p.startsWith('/routes')
    );
  } catch {
    return false;
  }
}

/**
 * Stricter than isStravaAuthenticatedUrl: only pages that require an account count as proof of
 * login. Athlete, club, route and activity pages can be viewed without one (#73).
 */
export function isStravaLoginProofUrl(urlString) {
  if (!isStravaAuthenticatedUrl(urlString)) return false;
  return /^\/(?:dashboard|onboarding|upload|athlete)(?:\/|$)/i.test(new URL(urlString).pathname);
}

function isValidStravaActivityUrl(urlString) {
  try {
    const u = new URL(String(urlString || ''));
    return (
      u.protocol === 'https:' &&
      isStravaHostname(u.hostname) &&
      /^\/activities\/\d+/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class StravaWebSessionService {
  constructor({
    windowFactory,
    onSaveState = () => {},
    initialState = { connected: false, athleteName: '' },
    uploadPollMs = 1200,
    maxPollAttempts = 30,
    navTimeoutMs = 45_000,
    stepTimeoutMs = 15_000,
    totalTimeoutMs = 120_000,
  } = {}) {
    this.windowFactory = windowFactory;
    this.onSaveState = onSaveState;
    this.state = {
      connected: Boolean(initialState?.connected),
      athleteName: initialState?.athleteName || '',
    };
    this.uploadPollMs = uploadPollMs;
    this.maxPollAttempts = maxPollAttempts;
    this.navTimeoutMs = navTimeoutMs;
    this.stepTimeoutMs = stepTimeoutMs;
    this.totalTimeoutMs = totalTimeoutMs;
  }

  getStatus() {
    return { ...this.state };
  }

  _updateState(next) {
    this.state = { ...this.state, ...next };
    this.onSaveState({ ...this.state });
    return this.getStatus();
  }

  openInteractiveLogin() {
    return new Promise((resolve, reject) => {
      const win = this.windowFactory({
        show: true,
        width: 520,
        height: 740,
        title: 'Logga in på Strava',
      });

      let completed = false;

      const handlePossibleAuth = async (_evt, navUrl) => {
        if (completed || win.isDestroyed()) return;
        const currentUrl = navUrl || win.webContents.getURL();
        if (!isStravaLoginProofUrl(currentUrl)) return;

        try {
          const domInfo = await win.webContents.executeJavaScript(`
            (() => {
              const avatar = document.querySelector('.athlete-name, [data-testid="athlete-name"], img.avatar-img[alt], img[title]');
              const name = (avatar?.textContent || avatar?.getAttribute?.('alt') || avatar?.getAttribute?.('title') || '').trim();
              const hasLoginForm = Boolean(document.querySelector('form[action*="/session"], input[name="password"]'));
              return { loggedIn: !hasLoginForm, athleteName: name || 'Strava-konto' };
            })();
          `);

          if (domInfo?.loggedIn) {
            completed = true;
            const status = this._updateState({
              connected: true,
              athleteName: domInfo.athleteName || 'Strava-konto',
            });
            if (!win.isDestroyed()) win.close();
            resolve(status);
          }
        } catch {
          // Wait for page settle
        }
      };

      win.webContents.on('did-navigate', handlePossibleAuth);
      win.webContents.on('did-navigate-in-page', handlePossibleAuth);

      win.on('closed', () => {
        if (!completed) {
          reject(new Error('Strava-inloggningsfönstret stängdes innan inloggningen var klar.'));
        }
      });

      win.loadURL(STRAVA_LOGIN_URL).catch((err) => {
        // Redirects abort the original load; that is not a failure
        if (completed || err?.code === 'ERR_ABORTED') return;
        reject(err);
        if (!win.isDestroyed()) win.close();
      });
    });
  }

  async uploadTcxActivity({
    tcxXml,
    name = 'RoburIndoorCycling Pass',
    description = '',
  }) {
    const tmpFile = path.join(
      os.tmpdir(),
      `roburindoorcycling-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tcx`
    );
    fs.writeFileSync(tmpFile, tcxXml, { encoding: 'utf8', mode: 0o600 });

    const win = this.windowFactory({
      show: false,
      width: 1024,
      height: 768,
      title: 'Strava Auto-Upload',
    });

    const deadlineMs = Date.now() + this.totalTimeoutMs;
    const step = (promise) =>
      withTimeout(promise, this.stepTimeoutMs, 'Strava svarade inte i tid (timeout). Försök igen.');

    try {
      await withTimeout(
        win.loadURL(STRAVA_UPLOAD_SELECT_URL),
        this.navTimeoutMs,
        'Anslutningen till Strava tog för lång tid (timeout).'
      );
      const landedUrl = win.webContents.getURL();

      if (!isStravaAuthenticatedUrl(landedUrl)) {
        this._updateState({ connected: false, athleteName: '' });
        throw new Error(
          'Din Strava-inloggning har gått ut — klicka på "Logga in på Strava" igen.'
        );
      }

      // Capture any pre-existing activity links BEFORE selecting the file (#50)
      const checkReady = await step(win.webContents.executeJavaScript(`
        (() => ({
          ready: Boolean(document.querySelector('input[type="file"]')),
          knownLinks: [...document.querySelectorAll('a[href*="/activities/"]')].map((a) => a.href),
        }))();
      `));

      if (!checkReady?.ready) {
        throw new Error('Kunde inte hitta uppladdningsfältet på Strava.');
      }

      const knownLinks = new Set(
        Array.isArray(checkReady?.knownLinks) ? checkReady.knownLinks : []
      );
      let saveClicked = false;
      let saveOutcomeUnknown = false;

      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      try {
        const doc = await step(dbg.sendCommand('DOM.getDocument', {}));
        const fileInput = await step(dbg.sendCommand('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input[type="file"]',
        }));
        if (!fileInput?.nodeId) {
          throw new Error('Hittade inget filfält på Strava.');
        }
        await step(dbg.sendCommand('DOM.setFileInputFiles', {
          nodeId: fileInput.nodeId,
          files: [tmpFile],
        }));
      } finally {
        try {
          dbg.detach();
        } catch {
          // ignore
        }
      }

      const knownArrJson = JSON.stringify([...knownLinks]);

      for (let attempt = 0; attempt < this.maxPollAttempts && Date.now() < deadlineMs; attempt++) {
        await new Promise((r) => setTimeout(r, this.uploadPollMs));

        const currentUrl = win.webContents.getURL();
        if (isValidStravaActivityUrl(currentUrl) && !knownLinks.has(currentUrl)) {
          return {
            pending: false,
            status: 'Uppladdad till Strava',
            activityUrl: currentUrl,
          };
        }

        const pollScript = `
          (() => {
            const known = new Set(${knownArrJson});
            const dupLink = document.querySelector('.error a[href*="/activities/"], .alert-error a[href*="/activities/"]');
            if (dupLink && /\\/activities\\/\\d+/.test(dupLink.href)) {
              return { duplicate: true, done: true, activityUrl: dupLink.href };
            }
            const errEl = document.querySelector('.upload-progress .error, .alert-error, .error-message');
            if (errEl && errEl.textContent.trim()) {
              return { error: errEl.textContent.trim() };
            }

            const nameInput = document.querySelector('input[name="name"], input[name*="title"], .activity-name input[type="text"]');
            if (nameInput && !nameInput.dataset.roburFilled) {
              nameInput.focus();
              nameInput.value = ${JSON.stringify(name)};
              nameInput.dispatchEvent(new Event('input', { bubbles: true }));
              nameInput.dispatchEvent(new Event('change', { bubbles: true }));
              nameInput.dataset.roburFilled = '1';
            }

            const descInput = document.querySelector('textarea[name="description"], textarea[name*="desc"]');
            if (descInput && !descInput.dataset.roburFilled && ${JSON.stringify(Boolean(description))}) {
              descInput.value = ${JSON.stringify(description)};
              descInput.dispatchEvent(new Event('input', { bubbles: true }));
              descInput.dispatchEvent(new Event('change', { bubbles: true }));
              descInput.dataset.roburFilled = '1';
            }

            const saveBtn = document.querySelector('button.save-activity:not([disabled]), input.save-activity:not([disabled]), form[action*="/activities"] button[type="submit"]:not([disabled]), .btn-accept:not([disabled])');
            if (saveBtn && !saveBtn.dataset.roburClicked) {
              saveBtn.dataset.roburClicked = '1';
              window.__roburSaveClicked = true;
              saveBtn.click();
              return { saving: true };
            }

            if (window.__roburSaveClicked) {
              const actLinks = [...document.querySelectorAll('a[href*="/activities/"]')];
              const fresh = actLinks.find((a) => /\\/activities\\/\\d+/.test(a.href) && !known.has(a.href));
              if (fresh) {
                return { done: true, activityUrl: fresh.href };
              }
            }

            return { waiting: true };
          })();
        `;
        let result;
        try {
          result = await step(win.webContents.executeJavaScript(pollScript));
        } catch {
          // The page may have started navigating because Save was just clicked. Reporting a
          // failure here could make the user upload the ride twice (#72).
          saveOutcomeUnknown = true;
          continue;
        }

        if (result?.error) {
          throw new Error(`Strava rapporterade: ${result.error}`);
        }
        if (result?.saving) {
          saveClicked = true;
        }
        if (result?.done && result.activityUrl) {
          if (result.duplicate && isValidStravaActivityUrl(result.activityUrl)) {
            return {
              pending: false,
              duplicate: true,
              status: 'Passet fanns redan på Strava',
              activityUrl: result.activityUrl,
            };
          }
          // Reject any pre-existing link seen before Save was clicked (#50)
          if (
            isValidStravaActivityUrl(result.activityUrl) &&
            !knownLinks.has(result.activityUrl) &&
            (saveClicked || knownLinks.size === 0)
          ) {
            return {
              pending: false,
              duplicate: false,
              status: 'Uppladdad till Strava',
              activityUrl: result.activityUrl,
            };
          }
        }
      }

      if (!saveClicked && !saveOutcomeUnknown) {
        throw new Error('Passet blev inte sparat på Strava – försök igen.');
      }

      return {
        pending: true,
        status: 'Strava bearbetar fortfarande passet i bakgrunden',
        activityUrl: 'https://www.strava.com/athlete/training',
      };
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
      if (!win.isDestroyed()) win.destroy();
    }
  }

  async logout(clearSessionFn = null) {
    if (typeof clearSessionFn === 'function') {
      await clearSessionFn();
    }
    return this._updateState({ connected: false, athleteName: '' });
  }
}
