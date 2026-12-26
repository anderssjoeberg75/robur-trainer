import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { installFakeDesktop } from './fake-desktop.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };
const LOGGED_IN = { loggedIn: true, email: 'a@example.com' };
const STRAVA = { connected: true, athleteName: 'Test' };
const MIXED_ZWO = {
  fileName: 'mix.zwo',
  content:
    '<workout_file><name>Mix</name><workout><FreeRide Duration="300"/><SteadyState Duration="600" Power="0.9"/></workout></workout_file>',
};

let server;
let browser;
let page;
let pageErrors;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(SRC, new URL(req.url, 'http://x').pathname);
    if (!file.startsWith(SRC) || !fs.existsSync(file)) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': TYPES[path.extname(file)] }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // CI uses the browser that is already installed on the runner
  const executablePath = process.env.UI_BROWSER_PATH;
  browser = await chromium.launch(
    executablePath ? { executablePath } : { channel: process.env.UI_BROWSER_CHANNEL || 'chrome' }
  );
});
afterAll(async () => {
  await browser?.close();
  server?.close();
});
afterEach(async () => {
  await page?.close();
  expect(pageErrors).toEqual([]);
});

async function open(cfg = {}) {
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => (cfg.dismissDialogs ? d.dismiss() : d.accept()));
  await page.addInitScript(installFakeDesktop, cfg);
  await page.goto(`http://127.0.0.1:${server.address().port}/renderer/index.html`);
  await page.waitForFunction(() => window.__calls?.some((c) => c[0] === 'checkForUpdate'));
}
const text = (sel) => page.textContent(sel);
const calls = (name) => page.evaluate((n) => window.__calls.filter((c) => c[0] === n), name);
const connectTrainer = async () => {
  await page.click('#btn-connect-trainer');
  await page.waitForSelector('#dot-trainer.online');
};
async function openFirstCockpit() {
  if (!(await page.isVisible('#view-cockpit'))) {
    if (!(await page.isVisible('#view-library'))) {
      await page.click('[data-view=library]');
    }
    await page.locator('#library-grid .btn-quick-ride').first().click();
    await page.waitForSelector('#view-cockpit.active');
  }
}
async function startRide() {
  await openFirstCockpit();
  await page.click('#btn-start-pause');
  await page.waitForFunction(() => document.querySelector('#ck-elapsed-time').textContent !== '00:00');
}
async function rideAndFinish() {
  await startRide();
  await page.click('#btn-finish-ride');
  await page.waitForSelector('#view-analysis.active');
}

describe('Renderer in a real browser', () => {
  it('starts with every button working and the built-in workouts visible', async () => {
    await open();
    expect(await page.locator('.workout-card').count()).toBe(12);
    // The background must really load under the page's content security policy
    const background = await page.evaluate(async () => {
      const img = new Image();
      img.src = getComputedStyle(document.body, '::before').backgroundImage.slice(5, -2);
      await img.decode();
      return img.naturalWidth;
    });
    expect(background).toBeGreaterThan(1900);
    expect(await page.isVisible('#recovery-banner')).toBe(false);
    expect(await page.isVisible('#update-banner')).toBe(false);
    expect(await page.locator('.dock [data-view=cockpit]').count()).toBe(0);
    await page.locator('#library-grid .btn-quick-ride').first().click();
    expect(await page.isVisible('#view-cockpit')).toBe(true);
  });

  it('navigates with the dock, which names each button and never covers the last controls', async () => {
    await open();
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.hover('[data-view=analysis]');
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('[data-view=analysis] .dock-label')).opacity === '1'
    );
    await page.click('[data-view=analysis]');
    expect(await page.getAttribute('[data-view=analysis]', 'aria-current')).toBe('page');
    expect(await page.locator('.dock [aria-current]').count()).toBe(1);
    await page.click('[data-view=library]');
    await page.locator('#library-grid .btn-quick-ride').first().click();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const dock = await page.locator('.dock').boundingBox();
    const controls = await page.locator('.trainer-control-bar').boundingBox();
    expect(controls.y + controls.height).toBeLessThanOrEqual(dock.y);
    await page.click('#btn-open-settings');
    expect(await page.isVisible('#modal-settings')).toBe(true);
  });

  it('#62: one unreadable file does not disable the app', async () => {
    await open({ customWorkoutsError: 'EBUSY: locked' });
    expect(await page.locator('.workout-card').count()).toBe(12);
    await page.waitForFunction(() => /egna pass/.test(document.querySelector('#toast-bar').textContent));
    await page.locator('#library-grid .btn-quick-ride').first().click();
    expect(await page.isVisible('#view-cockpit')).toBe(true);
  });

  it('#64: ERG resumes after a free-ride block despite quick start and slider use', async () => {
    await open({ zwo: MIXED_ZWO });
    await connectTrainer();
    await page.click('#btn-import-zwo');
    await page.click('[data-view=library]');
    await page.locator('.workout-card', { hasText: 'Mix' }).locator('.btn-quick-ride').click();
    await startRide();
    await page.locator('#inp-res-slider').fill('40');
    expect(await text('#ck-target-watts')).toBe('Motstånd 40%');
    await page.click('#btn-skip-block');
    expect(await text('#ck-target-watts')).toBe('180 W');
    await page.waitForFunction(() => window.__writes.some((w) => w[0] === 5 && w[1] === 180));
  });

  it('#71: a ride is uploaded once even if resend is attempted, and starts as queued', async () => {
    await open({ settings: LOGGED_IN, strava: STRAVA, uploadMs: 1200 });
    await connectTrainer();
    await rideAndFinish();
    const [[, saved]] = await calls('appendHistory');
    expect(saved.uploads).toMatchObject({ robur: 'queued', strava: 'queued' });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => window.__hist[0].uploads.strava === 'sent');
    expect(await calls('uploadStravaTcx')).toHaveLength(1);
    expect(await calls('uploadCompletedWorkout')).toHaveLength(1);
    await page.waitForFunction(() => !document.querySelector('[data-hist-sync]'));
  });

  const oldRide = (uploads) => ({
    history: [
      { id: 'ride-1', title: 'T', date: '2026-12-24', durationSec: 60, rideSource: 'hardware', uploads },
    ],
    rides: {
      'ride-1': {
        id: 'ride-1', workoutTitle: 'T', startedAtIso: '2026-12-24T10:00:00Z', rideSource: 'hardware',
        summary: { intensityFactor: 0.7 }, samples: [],
      },
    },
  });

  it('#71: an interrupted upload is sent at the next start', async () => {
    await open({ settings: LOGGED_IN, ...oldRide({ robur: 'queued', roburAccount: 'a@example.com' }) });
    await page.waitForFunction(() => window.__hist[0].uploads.robur === 'sent');
    expect(await calls('uploadCompletedWorkout')).toHaveLength(1);
  });

  it("#71: another account's ride is never sent automatically, but the user is reminded", async () => {
    await open({ settings: LOGGED_IN, ...oldRide({ robur: 'error', roburAccount: 'b@example.com' }) });
    await page.waitForFunction(() => /1 tidigare pass/.test(document.querySelector('#toast-bar').textContent));
    expect(await calls('uploadCompletedWorkout')).toHaveLength(0);
  });

  it('#72: an expired Strava login shows the login button', async () => {
    await open({ strava: STRAVA, stravaError: 'Din Strava-inloggning har gått ut' });
    await connectTrainer();
    await rideAndFinish();
    await page.waitForSelector('#btn-connect-strava-after', { state: 'visible' });
    await page.click('#btn-open-settings');
    expect(await text('#set-strava-status')).toContain('Ej inloggad');
  });

  it('#74: 2FA can be restarted and the password never lingers', async () => {
    await open();
    await page.click('#btn-open-settings');
    await page.click('#btn-open-robur-from-profile');
    await page.fill('#inp-robur-email', 'a@example.com');
    await page.fill('#inp-robur-password', 'secret');
    await page.click('#btn-submit-robur-login');
    await page.fill('#inp-robur-mfa', '1');
    await page.click('#btn-submit-robur-login');
    await page.waitForSelector('#robur-login-error:not(.hidden)');
    await page.click('#btn-restart-robur-login');
    await page.fill('#inp-robur-password', 'secret');
    await page.click('#btn-submit-robur-login');
    await page.waitForSelector('#inp-robur-mfa', { state: 'visible' });
    expect(await calls('loginRobur')).toHaveLength(2);
    await page.keyboard.press('Escape');
    expect(await page.inputValue('#inp-robur-password')).toBe('');
  });

  it('#75: file warnings are shown and the badge tells when saving failed', async () => {
    await open({ warnings: ['Passhistoriken var skadad.'], saveRideError: 'ENOSPC' });
    await page.waitForFunction(() => /skadad/.test(document.querySelector('#toast-bar').textContent));
    await connectTrainer();
    await rideAndFinish();
    expect(await text('#an-saved-badge')).toContain('KUNDE INTE SPARAS');
  });

  it('#77: simulator mode wins over a connected trainer and is never uploaded', async () => {
    await open({ strava: STRAVA });
    await connectTrainer();
    await page.click('#btn-open-settings');
    await page.click('#btn-toggle-sim');
    await page.click('#btn-close-settings');
    await page.evaluate(() => (window.__writes = []));
    await startRide();
    expect(await page.evaluate(() => window.__writes)).toEqual([]);
    await page.click('#btn-finish-ride');
    await page.waitForSelector('#view-analysis.active');
    expect((await calls('saveCompletedRide'))[0][1].rideSource).toBe('simulator');
    expect(await calls('uploadStravaTcx')).toHaveLength(0);
  });

  it('#77: an automatically enabled simulator is turned off when the trainer connects', async () => {
    await open();
    await rideAndFinish();
    expect(await text('#lbl-sim')).toBe('Simulator: PÅ');
    await connectTrainer();
    expect(await text('#lbl-sim')).toBe('Simulator: AV');
    await rideAndFinish();
    expect((await calls('saveCompletedRide'))[1][1].rideSource).toBe('hardware');
  });

  it('#78: automatic sending can be off while manual sending still works', async () => {
    await open({ settings: LOGGED_IN });
    await page.click('#btn-open-settings');
    await page.click('#btn-open-robur-from-profile');
    await page.uncheck('#chk-robur-autoupload');
    expect(await calls('setRoburAutoUpload')).toEqual([['setRoburAutoUpload', false]]);
    await page.keyboard.press('Escape');
    await connectTrainer();
    await rideAndFinish();
    expect(await calls('uploadCompletedWorkout')).toHaveLength(0);
    await page.click('#btn-retry-robur');
    await page.waitForFunction(() => window.__hist[0].uploads.robur === 'sent');
  });

  it('#79: the builder rejects empty and unreasonable values and empty workouts', async () => {
    await open();
    await page.click('#btn-open-builder');
    const watt = page.locator('[data-field=onPct]');
    await watt.fill('900');
    await page.click('#btn-save-built-workout');
    await watt.fill('');
    await page.click('[data-add-step=steady]'); // Redraws the list
    await page.click('#btn-save-built-workout');
    expect(await calls('saveCustomWorkout')).toHaveLength(0);
    await watt.fill('95');
    await page.locator('[data-field=onDurationMin]').fill('1.25');
    await page.click('#btn-save-built-workout');
    await page.waitForFunction(() => window.__calls.some((c) => c[0] === 'saveCustomWorkout'));
    await page.click('#btn-open-builder');
    for (let i = 0; i < 3; i++) await page.locator('[data-rm-step]').first().click();
    await page.click('#btn-save-built-workout');
    expect(await calls('saveCustomWorkout')).toHaveLength(1);
  });

  it('asks before a very short ride is saved, and continues when declined', async () => {
    await open({ dismissDialogs: true });
    await connectTrainer();
    await startRide();
    await page.click('#btn-finish-ride');
    expect(await text('#btn-start-pause')).toContain('Pausa');
    expect(await calls('saveCompletedRide')).toHaveLength(0);
  });

  it('deletes a ride after confirmation and shows available updates', async () => {
    await open({ ...oldRide({ robur: 'sent' }), update: { version: '9.9.9' } });
    await page.waitForSelector('#update-banner', { state: 'visible' });
    expect(await text('#update-banner-text')).toContain('RoburIndoorCycling 9.9.9');
    await page.click('[data-view=analysis]');
    await page.click('[data-hist-delete]');
    await page.waitForFunction(() => /Inga sparade pass/.test(document.querySelector('#history-list').textContent));
  });

  it('#93: does not auto-send person A failed ride to person B after account switch', async () => {
    await open({
      settings: { loggedIn: true, email: 'a@example.com' },
      roburUploadError: 'Tillfälligt fel',
      roburDirectLogin: true,
    });
    await connectTrainer();
    await startRide();
    await page.click('#btn-finish-ride');
    await page.waitForFunction(() => window.__calls.some((c) => c[0] === 'uploadCompletedWorkout'));
    expect(await calls('uploadCompletedWorkout')).toHaveLength(1);

    // Log out A and log in as B via Profil
    await page.click('#btn-open-settings');
    await page.click('#btn-open-robur-from-profile');
    await page.click('#btn-robur-logout');
    await page.click('#btn-open-settings');
    await page.click('#btn-open-robur-from-profile');
    await page.fill('#inp-robur-email', 'b@example.com');
    await page.fill('#inp-robur-password', 'pw');
    await page.click('#btn-submit-robur-login');
    await page.waitForFunction(() => window.__calls.some((c) => c[0] === 'syncRoburWorkouts'));
    expect(await calls('uploadCompletedWorkout')).toHaveLength(1);
  });

  it('#96: hides a corrupt custom workout card and still loads the 12 built-in workouts and history', async () => {
    await open({
      customWorkouts: [{ id: 'bad-1', title: 'Trasigt', blocks: [null] }],
      ...oldRide({ robur: 'sent' }),
    });
    expect(await page.locator('#library-grid .workout-card').count()).toBe(12);
    await page.click('[data-view=analysis]');
    expect(await text('#history-list')).toContain('2026-12-24');
  });

  it('#100 & #101: rejects empty/out-of-range profile values and shows toast without pageerror when save/logout fails', async () => {
    await open({
      settings: { loggedIn: true, email: 'a@example.com', ftpWatts: 250 },
      saveSettingsError: 'EBUSY: fil låst',
      logoutError: 'EBUSY: fil låst',
    });
    await page.click('#btn-open-settings');
    await page.fill('#set-ftp', '');
    await page.click('#btn-save-profile-only');
    expect(await calls('saveSettings')).toHaveLength(0);
    expect(await text('#toast-bar')).toMatch(/saknas|intervall/i);

    // Valid values but locked file -> toast error, zero pageerrors
    await page.fill('#set-ftp', '260');
    await page.fill('#set-weight', '72.3');
    await page.click('#btn-save-profile-only');
    await page.waitForFunction(() => /EBUSY/.test(document.querySelector('#toast-bar').textContent));

    await page.click('#btn-open-robur-from-profile');
    await page.click('#btn-robur-logout');
    await page.waitForFunction(() => /EBUSY/.test(document.querySelector('#toast-bar').textContent));
  });

  it('#102: shows Bluetooth-off hint when requestDevice cancels without user clicking cancel', async () => {
    await open({ bleRejectCancel: true });
    await page.click('#btn-connect-trainer');
    await page.waitForFunction(() => /Bluetooth är påslaget/i.test(document.querySelector('#toast-bar').textContent));
  });

  it('#106: pressing Space during delayed finish checkpoint does not reset ride ID or start time', async () => {
    await open({ checkpointMs: 300 });
    await connectTrainer();
    await startRide();
    await page.click('#btn-finish-ride');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__calls.some((c) => c[0] === 'saveCompletedRide'));
    const saved = (await calls('saveCompletedRide'))[0][1];
    const cpCall = (await calls('saveRideCheckpoint')).at(-1);
    expect(saved.id).toBe(cpCall[1].rideId);
  });

  it('#110: workout card title is keyboard-focusable, opens detail modal on Enter, and returns focus on Escape', async () => {
    await open();
    const firstTitle = page.locator('#library-grid .card-title').first();
    await firstTitle.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#modal-workout-detail', { state: 'visible' });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('btn-close-detail');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#modal-workout-detail', { state: 'hidden' });
    expect(await page.evaluate(() => document.activeElement?.className)).toContain('card-title');
  });

  it('keeps RoburformaAI, Strava, and Simulator controls inside the Profile modal and off the main page', async () => {
    await open();
    expect(await page.locator('#btn-hdr-robur-login').count()).toBe(0);
    expect(await page.locator('#btn-hdr-strava-login').count()).toBe(0);
    expect(await page.locator('#btn-banner-login').count()).toBe(0);
    expect(await page.locator('.top-header #btn-toggle-sim').count()).toBe(0);

    await page.click('#btn-open-settings');
    await page.waitForSelector('#modal-settings', { state: 'visible' });
    await page.waitForSelector('#btn-open-robur-from-profile', { state: 'visible' });
    await page.waitForSelector('#btn-connect-strava-oauth', { state: 'visible' });
    await page.waitForSelector('#modal-settings #btn-toggle-sim', { state: 'visible' });
    await page.click('#btn-open-robur-from-profile');
    await page.waitForSelector('#modal-robur-login', { state: 'visible' });
  });
});
