const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('roburDesktop', {
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),

  // RoburformaAI optional integration
  checkRoburStatus: (apiKey) => ipcRenderer.invoke('robur:check-status', apiKey),
  syncRoburWorkouts: (opts) => ipcRenderer.invoke('robur:sync-all', opts),
  uploadCompletedWorkout: (payload) => ipcRenderer.invoke('robur:upload-workout', payload),

  // Strava optional integration
  getStravaStatus: () => ipcRenderer.invoke('strava:status'),
  connectStravaOAuth: (creds) => ipcRenderer.invoke('strava:connect-oauth', creds),
  saveStravaTokens: (creds) => ipcRenderer.invoke('strava:save-tokens', creds),
  disconnectStrava: () => ipcRenderer.invoke('strava:disconnect'),
  uploadStravaTcx: (payload) => ipcRenderer.invoke('strava:upload-tcx', payload),

  // Standalone custom workouts & history
  listCustomWorkouts: () => ipcRenderer.invoke('workouts:list-custom'),
  saveCustomWorkout: (workout) => ipcRenderer.invoke('workouts:save-custom', workout),
  deleteCustomWorkout: (workoutId) => ipcRenderer.invoke('workouts:delete-custom', workoutId),
  listHistory: () => ipcRenderer.invoke('history:list'),
  appendHistory: (entry) => ipcRenderer.invoke('history:append', entry),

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
