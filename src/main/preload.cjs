const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('roburDesktop', {
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  checkRoburStatus: (apiKey) => ipcRenderer.invoke('robur:check-status', apiKey),
  syncRoburWorkouts: (opts) => ipcRenderer.invoke('robur:sync-all', opts),
  uploadCompletedWorkout: (payload) => ipcRenderer.invoke('robur:upload-workout', payload),
  listHistory: () => ipcRenderer.invoke('history:list'),
  appendHistory: (entry) => ipcRenderer.invoke('history:append', entry),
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
