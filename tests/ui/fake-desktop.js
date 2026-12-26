/**
 * Runs inside the page before the app starts: replaces the Electron preload bridge and
 * Bluetooth with controllable fakes. Everything the app calls is logged in window.__calls.
 */
export function installFakeDesktop(cfg) {
  const calls = (window.__calls = []);
  const hist = (window.__hist = cfg.history || []);
  const rides = cfg.rides || {};
  window.__strava = cfg.strava || { connected: false, athleteName: '' };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const settings = {
    ftpWatts: 200, weightKg: 78, maxHr: 186, restingHr: 55, customHrZones: null,
    loggedIn: false, email: '', autoUpload: true, useSimulator: false, ...cfg.settings,
  };
  const api = {
    loadSettings: () => settings,
    saveSettings: (p) => {
      if (cfg.saveSettingsError) throw new Error(cfg.saveSettingsError);
      return Object.assign(settings, p);
    },
    getStravaStatus: () => window.__strava,
    listCustomWorkouts: () => {
      if (cfg.customWorkoutsError) throw new Error(cfg.customWorkoutsError);
      return cfg.customWorkouts || [];
    },
    saveCustomWorkout: (w) => [w],
    consumeStorageWarnings: () => cfg.warnings || [],
    checkForUpdate: () => cfg.update || null,
    listHistory: () => hist,
    appendHistory: (e) => void hist.unshift(e),
    saveCompletedRide: (r) => {
      if (cfg.saveRideError) throw new Error(cfg.saveRideError);
      rides[r.id] = structuredClone(r);
    },
    getCompletedRide: (id) => (rides[id] ? structuredClone(rides[id]) : null),
    saveRideCheckpoint: async () => {
      if (cfg.checkpointMs) await wait(cfg.checkpointMs);
    },
    clearRideCheckpoint: () => {},
    updateRideUploads: (id, up) => {
      const h = hist.find((x) => x.id === id);
      if (h) h.uploads = { ...h.uploads, ...up };
    },
    deleteRide: (id) => void hist.splice(hist.findIndex((x) => x.id === id), 1),
    loadRideCheckpoint: () => cfg.checkpoint || null,
    importZwoFile: () => cfg.zwo,
    loginRobur: ({ email } = {}) => {
      if (cfg.roburDirectLogin) {
        Object.assign(settings, { loggedIn: true, email: email || 'user@example.com' });
        return { status: 'authenticated', email: settings.email, autoUpload: true };
      }
      return { status: 'mfa_required', mfaChallengeId: 'c1' };
    },
    logoutRobur: () => {
      if (cfg.logoutError) throw new Error(cfg.logoutError);
      Object.assign(settings, { loggedIn: false, email: '' });
      return { loggedIn: false };
    },
    verifyRoburMfa: () => {
      throw new Error('Koden har gått ut');
    },
    setRoburAutoUpload: (on) => ({ autoUpload: on }),
    syncRoburWorkouts: () => ({
      athlete: { ftpWatts: 200, weightKg: 78, maxHr: 186, restingHr: 55 },
      hrZones: [], readiness: {}, plannedWorkouts: [], skippedWorkouts: [],
    }),
    uploadStravaTcx: async () => {
      await wait(cfg.uploadMs || 0);
      if (cfg.stravaError) {
        window.__strava = { connected: false, athleteName: '' };
        throw new Error(cfg.stravaError);
      }
      return { activityUrl: 'https://www.strava.com/activities/1' };
    },
    uploadCompletedWorkout: async () => {
      await wait(cfg.uploadMs || 0);
      if (cfg.roburUploadError) throw new Error(cfg.roburUploadError);
      return { activity_id: 1 };
    },
    cancelBleSelection: () => {},
    onBleDevicesUpdated: () => {},
    onRoburSessionExpired: () => {},
  };
  window.roburDesktop = new Proxy(api, {
    get: (t, name) => async (...args) => {
      calls.push([name, ...args.map((a) => JSON.parse(JSON.stringify(a) ?? 'null'))]);
      return t[name]?.(...args);
    },
  });

  // A trainer that reports 150 W every 200 ms
  const characteristic = () =>
    Object.assign(new EventTarget(), {
      startNotifications: async () => {},
      writeValueWithResponse: async (f) => void (window.__writes ||= []).push([...f]),
    });
  const bike = characteristic();
  const control = characteristic();
  const device = (window.__device = Object.assign(new EventTarget(), { name: 'KICKR TEST' }));
  device.gatt = {
    connected: false,
    disconnect() {},
    async connect() {
      this.connected = true;
      const service = { getCharacteristic: async (u) => (u === 0x2ad9 ? control : bike) };
      return { getPrimaryService: async () => service };
    },
  };
  Object.defineProperty(navigator, 'bluetooth', {
    value: {
      requestDevice: async () => {
        if (cfg.bleRejectCancel) throw new Error('User cancelled the requestDevice() chooser.');
        return device;
      },
    },
  });
  setInterval(() => {
    if (!device.gatt.connected) return;
    const v = new DataView(new ArrayBuffer(4));
    v.setUint16(0, 0x41, true);
    v.setInt16(2, 150, true);
    bike.value = v;
    bike.dispatchEvent(new Event('characteristicvaluechanged'));
  }, 200);
}
