import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RoburFormaClient,
  isCyclingOrEnduranceSession,
  isWithinPlanWindow,
} from '../src/core/robur-api-client.js';
import { RoburAuthService, normalizeUserPayload } from '../src/core/robur-auth-service.js';
import { RELEASES_PAGE, findNewerRelease, isNewerVersion } from '../src/core/update-check.js';
import { normalizeRoburPlannedWorkout, parseZwoWorkout } from '../src/core/workout-parser.js';
import { sanitizeSettingsPatch } from '../src/main/ipc-security.js';
import { AppStorage } from '../src/main/storage.js';
import { StravaWebSessionService, isStravaLoginProofUrl } from '../src/main/strava-web-session.js';
import { BleHardwareManager } from '../src/renderer/ble-hardware-manager.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

describe('Parser (#63, #69)', () => {
  it('reads huge attribute text in linear time', () => {
    for (const filler of ['b', ' ']) {
      const t0 = performance.now();
      const w = parseZwoWorkout(
        `<workout><SteadyState a${filler.repeat(1_000_000)} Duration="600" Power="0.9"/></workout>`
      );
      expect(performance.now() - t0).toBeLessThan(500);
      expect(w.blocks[0].durationSec).toBe(600);
    }
  });

  it.each([
    ['1h', 60], ['1 h', 60], ['1h30', 90], ['1 h 30 min', 90], ['1:30', 90],
    ['1,5 timmar', 90], ['90 min', 90], ['90', 90],
  ])('duration %s is %i minutes', (duration, minutes) => {
    const w = normalizeRoburPlannedWorkout({ title: 'Distans', duration });
    expect(w.totalDurationSec).toBe(minutes * 60);
  });

  it.each([
    ['3x10 min @ 250 W', 3, 600, 250],
    ['4x4 min 280 watt', 4, 240, 280],
    ['3x10 min @ 240-260W', 3, 600, 250],
    ['10x30 sek @ 120%, vila 30 s', 10, 30, 240],
  ])('%s', (description, count, sec, watts) => {
    const w = normalizeRoburPlannedWorkout({ title: 'Pass', description, duration_minutes: 60 }, 200);
    const on = w.blocks.filter((b) => b.type === 'interval_on');
    expect(on).toHaveLength(count);
    expect(on[0].durationSec).toBe(sec);
    expect(Math.round(on[0].powerStartPct * 200)).toBe(watts);
    if (sec === 30) expect(w.blocks.find((b) => b.type === 'interval_off').durationSec).toBe(30);
  });

  it('warns about intervals it cannot read, and still never reads metres as minutes', () => {
    const w = normalizeRoburPlannedWorkout({ title: 'Pass', description: '8x400 m', duration_minutes: 45 });
    expect(w.blocks.some((b) => b.type === 'interval_on')).toBe(false);
    expect(w.warnings.join()).toMatch(/inte kunde tolkas/);
  });
});

describe('Trainer control (#65, #66)', () => {
  const manager = (delayMs = 5) => {
    const writes = [];
    const m = new BleHardwareManager({ bluetooth: {} });
    m.controlChar = { writeValueWithResponse: async (f) => (await tick(delayMs), writes.push([...f])) };
    m.trainerProtocol = 'FTMS';
    return { m, writes };
  };

  it('ends in ERG after ERG -> resistance -> ERG at the same watts', async () => {
    const { m, writes } = manager();
    await Promise.all([m.setErgTargetWatts(200), m.setManualResistancePercent(25)]);
    await m.setErgTargetWatts(200);
    expect(writes.at(-1)).toEqual([0x05, 200, 0]);
  });

  it('sends only the newest of many slider steps, and drops them all on release', async () => {
    const { m, writes } = manager();
    for (let i = 0; i < 60; i++) void m.setManualResistancePercent(i);
    await m._writeQueue;
    expect(writes).toHaveLength(1);
    void m.setErgTargetWatts(300);
    await m.releaseLoad();
    expect(writes.at(-1)[0]).toBe(0x11);
    expect(writes.some((w) => w[0] === 0x05)).toBe(false);
  });

  async function connectDenying(isDenied) {
    const writes = [];
    const warnings = [];
    let notify;
    const control = {
      startNotifications: async () => {},
      addEventListener: (_t, fn) => (notify = fn),
      writeValueWithResponse: async (f) => {
        writes.push([...f]);
        const code = isDenied(f[0], writes) ? 0x05 : 0x01;
        setTimeout(() => notify({ target: { value: new Uint8Array([0x80, f[0], code]) } }), 0);
      },
    };
    const bike = { startNotifications: async () => {}, addEventListener() {} };
    const device = {
      addEventListener() {},
      gatt: {
        connected: true,
        connect: async () => ({
          getPrimaryService: async () => ({
            getCharacteristic: async (u) => (u === 0x2ad9 ? control : bike),
          }),
        }),
      },
    };
    const m = new BleHardwareManager({
      bluetooth: { requestDevice: async () => device },
      onControlWarning: (w) => warnings.push(w),
    });
    await m.connectTrainer();
    return { m, writes, warnings };
  }

  it('does not flood a trainer that denies everything, and warns once', async () => {
    const { m, writes, warnings } = await connectDenying(() => true);
    await tick(50);
    await m.setErgTargetWatts(200);
    await tick(50);
    expect(writes.length).toBeLessThan(8);
    expect(warnings).toHaveLength(1);
  });

  it('regains control after a single denied target', async () => {
    const { m, writes, warnings } = await connectDenying(
      (op, w) => op === 0x05 && w.filter((x) => x[0] === 0x05).length === 1
    );
    await m.setErgTargetWatts(200);
    await tick(30);
    await m.setErgTargetWatts(200);
    expect(writes.map((w) => w[0])).toEqual([0, 7, 5, 0, 7, 5]);
    expect(warnings).toHaveLength(0);
  });
});

describe('RoburformaAI (#67, #68, #70, #74, #81)', () => {
  it('keeps the own max heart rate and uses the age formula only for the default', () => {
    const born = { email: 'a', profile: { birth_date: '1976-01-01' } };
    const max = (data, profile) => normalizeUserPayload(data, 200, profile).athlete;
    expect(max(born, { maxHr: 197, maxHrSource: 'user' }).maxHr).toBe(197);
    expect(max(born, { maxHr: 186, maxHrSource: 'default' }).maxHr).toBeLessThan(180);
    expect(max({ profile: { max_hr: 190 } }, { maxHr: 197, maxHrSource: 'user' })).toMatchObject({
      maxHr: 190,
      maxHrSource: 'remote',
    });
  });

  it('shows only the plan window, sorted, and builds a workout despite a broken ZWO', async () => {
    const day = (offset) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const urls = [];
    const s = (uuid, offset) => ({
      uuid, title: uuid, sport: 'cycling', date: day(offset),
      segments: [{ duration_min: 10, power_pct_ftp: 70 }],
    });
    const client = new RoburFormaClient({
      sessionCookie: 'healthchat_session=x',
      fetchFn: async (u) => {
        urls.push(u);
        if (u.includes('/zwo')) return new Response('<html>oops</html>');
        if (u.includes('/training/sessions')) return json([s('later', 3), s('old', -30), s('far', 40), s('today', 0)]);
        return json({ email: 'a', profile: {} });
      },
    });
    const bundle = await client.syncAthleteAndWorkouts({ days: 14 });
    expect(bundle.plannedWorkouts.map((w) => w.title)).toEqual(['today', 'later']);
    expect(bundle.skippedWorkouts).toEqual([]);
    expect(urls.filter((u) => u.includes('/zwo'))).toHaveLength(2);
    expect(isWithinPlanWindow({ title: 'no date' }, 14)).toBe(true);
  });

  it.each([
    [{ type: 'tempo', title: 'Cykel: Tempo 3x12 min' }, true],
    [{ type: 'interval', title: 'Cykelintervaller 5x4 min' }, true],
    [{ sport: 'VirtualRun', title: 'Löpband' }, false],
    [{ sport: 'VirtualRide' }, true],
    [{ sport: 'indoor_cycling' }, true],
  ])('%j -> cycling %s', (item, expected) => {
    expect(isCyclingOrEnduranceSession(item)).toBe(expected);
  });

  it('keeps the whole session cookie, or reports that none was received', async () => {
    const login = (cookie) =>
      new RoburAuthService({
        sessionCookie: 'healthchat_session=old',
        fetchFn: async () => new Response('{"email":"a"}', { headers: cookie ? { 'set-cookie': cookie } : {} }),
      }).login({ email: 'a', password: 'x' });
    expect((await login('healthchat_session=abc%2Bdef; Path=/')).sessionCookie).toBe('healthchat_session=abc%2Bdef');
    expect((await login('healthchat_session=ab+cd/ef==')).sessionCookie).toBe('healthchat_session=ab+cd/ef==');
    await expect(login(null)).rejects.toThrow(/ingen session/);
    await expect(login('healthchat_session=a"b')).rejects.toThrow(/ingen session/);
  });

  it('reads several cookies joined into one header', async () => {
    const headers = {
      get: () => 'hc_device=d1; Expires=Wed, 09 Jun 2027 10:00:00 GMT, healthchat_session=s1; Path=/',
    };
    const auth = new RoburAuthService({ fetchFn: async () => ({ ok: true, headers, json: async () => ({}) }) });
    expect((await auth.login({ email: 'a', password: 'x' })).sessionCookie).toBe('healthchat_session=s1; hc_device=d1');
  });

  it('explains network errors in Swedish and never shows an HTML error page', async () => {
    const offline = async () => {
      throw new TypeError('fetch failed');
    };
    const sessionCookie = 'healthchat_session=x';
    await expect(new RoburAuthService({ fetchFn: offline }).login({ email: 'a', password: 'x' })).rejects.toThrow(/Kunde inte nå/);
    await expect(new RoburFormaClient({ sessionCookie, fetchFn: offline }).syncAthleteAndWorkouts()).rejects.toThrow(/Kunde inte nå/);
    const upload = new RoburFormaClient({
      sessionCookie,
      fetchFn: async () => new Response('<html>boom</html>', { status: 500 }),
    }).uploadCompletedWorkout({ summary: {}, workoutTitle: 'T' });
    await expect(upload).rejects.toThrow(/^Kunde inte spara passet till RoburformaAI \(HTTP 500\)\.$/);
  });
});

describe('Strava web session (#72, #73)', () => {
  const fakeWindow = (web, loadURL = async () => {}) => {
    const win = { destroyed: false, isDestroyed: () => win.destroyed, on() {}, loadURL };
    win.close = win.destroy = () => (win.destroyed = true);
    win.webContents = { on() {}, getURL: () => 'https://www.strava.com/upload/select', ...web };
    return win;
  };
  const service = (win) =>
    new StravaWebSessionService({ windowFactory: () => win, stepTimeoutMs: 20, uploadPollMs: 1, maxPollAttempts: 3 });
  const dbg = { attach() {}, detach() {}, sendCommand: async () => ({ root: { nodeId: 1 }, nodeId: 2 }) };

  it('gives up on a page that never answers, and cleans up', async () => {
    const win = fakeWindow({ executeJavaScript: () => new Promise(() => {}), debugger: dbg });
    await expect(service(win).uploadTcxActivity({ tcxXml: '<x/>' })).rejects.toThrow(/timeout/);
    expect(win.destroyed).toBe(true);
  });

  it('reports pending, not failure, when the page stops answering after Save', async () => {
    const answers = [{ ready: true, knownLinks: [] }, { saving: true }];
    const win = fakeWindow({
      executeJavaScript: () => (answers.length ? Promise.resolve(answers.shift()) : new Promise(() => {})),
      debugger: dbg,
    });
    expect((await service(win).uploadTcxActivity({ tcxXml: '<x/>' })).pending).toBe(true);
  });

  it('accepts only account pages as proof of login', () => {
    const ok = (p) => isStravaLoginProofUrl(`https://www.strava.com${p}`);
    for (const p of ['/dashboard', '/dashboard/following', '/onboarding', '/athlete/training']) expect(ok(p)).toBe(true);
    for (const p of ['/athletes/123', '/clubs/x', '/routes/1', '/activities/1', '/login']) expect(ok(p)).toBe(false);
  });

  it('closes the login window when the network is down, but not on redirects', async () => {
    const failing = (code) => async () => {
      throw Object.assign(new Error(code), { code });
    };
    const win = fakeWindow({}, failing('ERR_INTERNET_DISCONNECTED'));
    await expect(service(win).openInteractiveLogin()).rejects.toThrow();
    expect(win.destroyed).toBe(true);
    const redirected = fakeWindow({}, failing('ERR_ABORTED'));
    void service(redirected).openInteractiveLogin();
    await tick(5);
    expect(redirected.destroyed).toBe(false);
  });
});

describe('Storage (#67, #75, #76, history tools)', () => {
  let dir;
  let store;
  const file = (...p) => path.join(dir, ...p);
  const ride = (id) => ({
    id, workoutTitle: `Pass ${id}`, startedAtIso: '2026-12-01T10:00:00Z', summary: { durationSec: 60, tss: 5 }, samples: [1],
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-'));
    store = new AppStorage({ baseDir: dir });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('remembers where max heart rate came from, also for older files', () => {
    expect(store.loadSettings().maxHrSource).toBe('default');
    fs.writeFileSync(file('settings.json'), '{"maxHr":197}');
    expect(store.loadSettings().maxHrSource).toBe('user');
    store.saveSettings(sanitizeSettingsPatch({ maxHr: 173, maxHrSource: 'default' }));
    expect(store.loadSettings()).toMatchObject({ maxHr: 173, maxHrSource: 'default' });
    expect(sanitizeSettingsPatch({ maxHrSource: 'evil' })).toEqual({});
  });

  it('rebuilds a damaged history from the ride files and says so, without queueing uploads', () => {
    store.saveCompletedRide(ride('ride-1'));
    store.saveCompletedRide(ride('ride-2'));
    fs.writeFileSync(file('ride-history.json'), '{broken');
    const list = store.loadRideHistory();
    expect(list.map((r) => r.id)).toEqual(['ride-2', 'ride-1']);
    expect(list[0].uploads.robur).toBe('unknown');
    fs.writeFileSync(file('custom-workouts.json'), '{broken');
    store.loadCustomWorkouts();
    expect(store.consumeWarnings()).toHaveLength(2);
  });

  it('leaves no temporary files behind', () => {
    fs.mkdirSync(file('custom-workouts.json')); // Makes the final rename fail
    store.loadCustomWorkouts = () => [];
    expect(() => store.saveCustomWorkout({ id: 'a' })).toThrow();
    const tmp = () => fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
    expect(tmp()).toEqual([]);
    fs.writeFileSync(file('settings.json.tmp-1-2-abc123'), '{');
    store = new AppStorage({ baseDir: dir });
    expect(tmp()).toEqual([]);
  });

  it('clears the checkpoint from older versions, with and without an ID', () => {
    for (const extra of [{ rideId: 'ride-1' }, {}]) {
      fs.writeFileSync(file('active-ride.json'), JSON.stringify({ ...extra, samples: [1] }));
      const cp = store.loadActiveRideCheckpoint();
      store.clearActiveRideCheckpoint(cp.rideId);
      expect(store.loadActiveRideCheckpoint()).toBe(null);
    }
  });

  it('finds an older ride with data behind a newer empty checkpoint', async () => {
    store.saveActiveRideCheckpoint({ rideId: 'ride-10', samples: [1] });
    await tick(5);
    store.saveActiveRideCheckpoint({ rideId: 'ride-11', samples: [] });
    expect(store.loadActiveRideCheckpoint().rideId).toBe('ride-10');
    expect(fs.readdirSync(file('checkpoints'))).toHaveLength(1);
  });

  it('deletes a ride and restores it from a backup without touching newer data', () => {
    store.saveCompletedRide(ride('ride-1'));
    store.appendRideHistory({ id: 'ride-1', title: 'A', uploads: { strava: 'sent' } });
    store.saveCustomWorkout({
      id: 'w1',
      title: 'W1',
      totalDurationSec: 600,
      blocks: [{ durationSec: 600, startSec: 0, endSec: 600, powerStartPct: 0.75, powerEndPct: 0.75 }],
    });
    store.saveRoburSession({ email: 'a', sessionCookie: 'healthchat_session=x' });
    const backup = store.backupTo(dir);
    expect(path.basename(backup)).toMatch(/^RoburIndoorCycling-backup-/);
    expect(fs.readdirSync(backup).sort()).toEqual(['custom-workouts.json', 'ride-history.json', 'rides']);

    expect(store.deleteRide('ride-1')).toEqual([]);
    expect(store.loadCompletedRide('ride-1')).toBe(null);
    expect(() => store.deleteRide('../settings')).toThrow();
    store.saveCompletedRide(ride('ride-2'));
    store.appendRideHistory({ id: 'ride-2', title: 'B' });

    expect(store.restoreFrom(backup)).toEqual({ restored: 1 });
    expect(store.loadRideHistory().map((r) => r.id)).toEqual(['ride-2', 'ride-1']);
    expect(store.loadRideHistory()[1].uploads.strava).toBe('sent');
    expect(store.loadCustomWorkouts()).toHaveLength(1);
    expect(() => store.restoreFrom(file('checkpoints'))).toThrow(/inte en säkerhetskopia/);
  });
});

describe('Update check', () => {
  it('compares versions, targets RoburIndoorCycling GitHub releases, and stays silent on errors', async () => {
    expect(RELEASES_PAGE).toBe(
      'https://github.com/anderssjoeberg75/RoburIndoorCycling/releases/latest'
    );
    expect(isNewerVersion('v1.10.0', '1.9.9')).toBe(true);
    expect(isNewerVersion('1.5.1', '1.5.1')).toBe(false);
    expect(isNewerVersion('nightly', '1.5.1')).toBe(false);
    let requestedUrl = '';
    let requestedUa = '';
    expect(
      await findNewerRelease('1.5.1', async (url, opts) => {
        requestedUrl = String(url);
        requestedUa = opts?.headers?.['User-Agent'] || '';
        return json({ tag_name: 'v1.6.0' });
      })
    ).toEqual({ version: '1.6.0' });
    expect(requestedUrl).toBe(
      'https://api.github.com/repos/anderssjoeberg75/RoburIndoorCycling/releases/latest'
    );
    expect(requestedUa).toBe('RoburIndoorCycling');
    expect(await findNewerRelease('1.5.1', async () => json({}, 403))).toBe(null);
    expect(await findNewerRelease('1.5.1', async () => Promise.reject(new Error('x')))).toBe(null);
  });
});
