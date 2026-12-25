const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('roburDesktop', {
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  consumeStorageWarnings: () => ipcRenderer.invoke('storage:consume-warnings'),
  checkForUpdate: () => ipcRenderer.invoke('app:check-update'),
  openReleasesPage: () => ipcRenderer.invoke('app:open-releases'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),

  // RoburformaAI Simple Login (Email + Password + 2FA, zero API keys!)
  getRoburAuthStatus: () => ipcRenderer.invoke('robur:auth-status'),
  loginRobur: (creds) => ipcRenderer.invoke('robur:login', creds),
  verifyRoburMfa: (payload) => ipcRenderer.invoke('robur:verify-mfa', payload),
  openRoburWebLogin: () => ipcRenderer.invoke('robur:web-login'),
  setRoburAutoUpload: (enabled) => ipcRenderer.invoke('robur:set-auto-upload', enabled),
  logoutRobur: () => ipcRenderer.invoke('robur:logout'),
  syncRoburWorkouts: (opts) => ipcRenderer.invoke('robur:sync-all', opts),
  uploadCompletedWorkout: (payload) => ipcRenderer.invoke('robur:upload-workout', payload),
  onRoburSessionExpired: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('robur:session-expired', handler);
    return () => ipcRenderer.removeListener('robur:session-expired', handler);
  },

  // Strava Direct Login (zero Client ID / Secret!)
  getStravaStatus: () => ipcRenderer.invoke('strava:status'),
  loginStrava: () => ipcRenderer.invoke('strava:login'),
  disconnectStrava: () => ipcRenderer.invoke('strava:disconnect'),
  uploadStravaTcx: (payload) => ipcRenderer.invoke('strava:upload-tcx', payload),

  // Standalone custom workouts, unlimited history & per-ride 1 Hz payloads
  listCustomWorkouts: () => ipcRenderer.invoke('workouts:list-custom'),
  saveCustomWorkout: (workout) => ipcRenderer.invoke('workouts:save-custom', workout),
  deleteCustomWorkout: (workoutId) => ipcRenderer.invoke('workouts:delete-custom', workoutId),
  listHistory: () => ipcRenderer.invoke('history:list'),
  appendHistory: (entry) => ipcRenderer.invoke('history:append', entry),
  saveCompletedRide: (ridePayload) => ipcRenderer.invoke('history:save-ride', ridePayload),
  getCompletedRide: (rideId) => ipcRenderer.invoke('history:get-ride', rideId),
  deleteRide: (rideId) => ipcRenderer.invoke('history:delete-ride', rideId),
  backupHistory: () => ipcRenderer.invoke('history:backup'),
  restoreHistory: () => ipcRenderer.invoke('history:restore'),
  updateRideUploads: (rideId, uploads) =>
    ipcRenderer.invoke('history:update-uploads', { rideId, uploads }),

  // Active ride protection, power-save blocker & isolated per-ride crash checkpoints (#12, #28, #46)
  setRideActive: (active) => ipcRenderer.invoke('ride:set-active', Boolean(active)),
  saveRideCheckpoint: (checkpoint) => ipcRenderer.invoke('ride:save-checkpoint', checkpoint),
  loadRideCheckpoint: (rideId) => ipcRenderer.invoke('ride:load-checkpoint', rideId),
  clearRideCheckpoint: (rideId) => ipcRenderer.invoke('ride:clear-checkpoint', rideId),

  // Files & external links
  importZwoFile: () => ipcRenderer.invoke('file:import-zwo'),
  saveTcxFile: (payload) => ipcRenderer.invoke('file:save-tcx', payload),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

  // Bluetooth picker IPC
  onBleDevicesUpdated: (callback) => {
    const handler = (_evt, devices) => callback(devices);
    ipcRenderer.on('ble:devices-updated', handler);
    return () => ipcRenderer.removeListener('ble:devices-updated', handler);
  },
  selectBleDevice: (deviceId) => ipcRenderer.invoke('ble:select-device', deviceId),
  cancelBleSelection: () => ipcRenderer.invoke('ble:cancel-selection'),
});
