import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STRAVA_PARTITION = 'persist:strava';
const STRAVA_LOGIN_URL = 'https://www.strava.com/login';
const STRAVA_UPLOAD_SELECT_URL = 'https://www.strava.com/upload/select';

export function isStravaAuthenticatedUrl(urlString) {
  try {
    const u = new URL(String(urlString || ''));
    if (!u.hostname.endsWith('strava.com')) return false;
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
        if (!isStravaAuthenticatedUrl(currentUrl)) return;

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
        if (!completed) reject(err);
      });
    });
  }

  async uploadTcxActivity({
    tcxXml,
    name = 'RoburTrainer Pass',
    description = '',
  }) {
    const tmpFile = path.join(
      os.tmpdir(),
      `roburtrainer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.tcx`
    );
    fs.writeFileSync(tmpFile, tcxXml, { encoding: 'utf8', mode: 0o600 });

    const win = this.windowFactory({
      show: false,
      width: 1024,
      height: 768,
      title: 'Strava Auto-Upload',
    });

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

      const checkReady = await win.webContents.executeJavaScript(`
        (() => ({
          ready: Boolean(document.querySelector('input[type="file"]'))
        }))();
      `);

      if (!checkReady?.ready) {
        throw new Error('Kunde inte hitta uppladdningsfältet på Strava.');
      }

      // Attach Chromium DevTools Protocol briefly to assign the .TCX file to <input type="file">
      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      try {
        const doc = await dbg.sendCommand('DOM.getDocument', {});
        const fileInput = await dbg.sendCommand('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input[type="file"]',
        });
        if (!fileInput?.nodeId) {
          throw new Error('Hittade inget filfält på Strava.');
        }
        await dbg.sendCommand('DOM.setFileInputFiles', {
          nodeId: fileInput.nodeId,
          files: [tmpFile],
        });
      } finally {
        try {
          dbg.detach();
        } catch {
          // ignore
        }
      }

      // Poll until Strava processes the .TCX file, fills title/description, saves, and yields activity URL
      for (let attempt = 0; attempt < this.maxPollAttempts; attempt++) {
        await new Promise((r) => setTimeout(r, this.uploadPollMs));

        const currentUrl = win.webContents.getURL();
        if (/\/activities\/\d+/.test(currentUrl)) {
          return {
            pending: false,
            status: 'Uppladdad till Strava',
            activityUrl: currentUrl,
          };
        }

        const step = await win.webContents.executeJavaScript(`
          (() => {
            // Check for explicit upload error banner (including duplicate notice which links to existing activity)
            const dupLink = document.querySelector('.error a[href*="/activities/"], .alert-error a[href*="/activities/"]');
            if (dupLink && /\\/activities\\/\\d+/.test(dupLink.href)) {
              return { duplicate: true, done: true, activityUrl: dupLink.href };
            }
            const errEl = document.querySelector('.upload-progress .error, .alert-error, .error-message');
            if (errEl && errEl.textContent.trim()) {
              return { error: errEl.textContent.trim() };
            }

            // Fill workout title & description once Strava renders the activity metadata inputs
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

            // Click Save & View button once enabled
            const saveBtn = document.querySelector('button.save-activity:not([disabled]), input.save-activity:not([disabled]), form[action*="/activities"] button[type="submit"]:not([disabled]), .btn-accept:not([disabled])');
            if (saveBtn && !saveBtn.dataset.roburClicked) {
              saveBtn.dataset.roburClicked = '1';
              saveBtn.click();
              return { saving: true };
            }

            const actLink = document.querySelector('a[href*="/activities/"]');
            if (actLink && /\\/activities\\/\\d+/.test(actLink.href)) {
              return { done: true, activityUrl: actLink.href };
            }

            return { waiting: true };
          })();
        `);

        if (step?.error) {
          throw new Error(`Strava rapporterade: ${step.error}`);
        }
        if (step?.done && step.activityUrl) {
          return {
            pending: false,
            duplicate: Boolean(step.duplicate),
            status: step.duplicate ? 'Passet fanns redan på Strava' : 'Uppladdad till Strava',
            activityUrl: step.activityUrl,
          };
        }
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
