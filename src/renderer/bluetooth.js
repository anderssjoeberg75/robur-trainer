/** Bluetooth trainer and heart rate connection UI. */
import { setSimulatorEnabled } from './account.js';
import { BleHardwareManager } from './ble-hardware-manager.js';
import { pauseCurrentSession, updateControlModeUi } from './cockpit.js';
import { $, showToast, state } from './state.js';

/* ---------- Bluetooth Hardware ---------- */
export function setupBluetoothManager() {
  state.ble = new BleHardwareManager({
    autoReconnect: true,
    onControlWarning: (msg) => showToast(msg, true),
    onHrDisconnect: () =>
      showToast('Pulsbandet tappade anslutningen – försöker återansluta...', true),
    onReconnectFailed: (kind) =>
      showToast(
        kind === 'hr'
          ? 'Kunde inte återansluta pulsbandet – anslut det igen i toppraden.'
          : 'Kunde inte återansluta KICKR – anslut den igen i toppraden.',
        true
      ),
    onTrainerUnexpectedDisconnect: () => {
      if (
        state.engine &&
        state.engine.getState().status === 'running' &&
        state.engine.getState().rideSource === 'hardware'
      ) {
        pauseCurrentSession(
          'Wahoo KICKR tappade Bluetooth-anslutningen — passet pausades automatiskt och försöker återansluta...'
        );
      } else {
        showToast('Wahoo KICKR kopplades från Bluetooth.', true);
      }
    },
    onTelemetry: (t) => {
      state.liveSensor = { ...state.liveSensor, ...t };
      if (!state.engine || state.engine.getState().status !== 'running') {
        $('ck-live-watts').textContent = String(t.powerWatts ?? 0);
        $('ck-live-hr').textContent = t.heartRateBpm ? String(t.heartRateBpm) : '--';
        $('ck-live-cadence').textContent =
          t.cadenceRpm != null ? String(t.cadenceRpm) : '--';
      }
    },
    onStatusChange: (st) => {
      // The app turned the simulator on only because the trainer was away; undo that now (#77)
      if (st.trainerConnected && !state.bleStatus.trainerConnected && state.simulatorAutoEnabled) {
        setSimulatorEnabled(false, false);
      }
      state.bleStatus = st;
      $('dot-trainer').className = st.trainerConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-trainer').textContent = st.trainerConnected
        ? `🚲 ${st.trainerName}${st.canControl === false ? ' (Mätare)' : ''}`
        : '🚲 Anslut KICKR';

      $('dot-hr').className = st.hrConnected ? 'status-dot online' : 'status-dot offline';
      $('lbl-hr').textContent = st.hrConnected ? `❤️ ${st.hrName}` : '❤️ Anslut Puls';

      updateControlModeUi();
    },
  });

  window.roburDesktop.onBleDevicesUpdated((devices) => {
    const listEl = $('ble-device-list');
    if (!devices || devices.length === 0) {
      listEl.innerHTML = `<div class="ble-scanning-placeholder">📡 Söker efter Bluetooth-enheter...</div>`;
      return;
    }
    listEl.innerHTML = '';
    devices.forEach((d) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ble-device-btn';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = d.deviceName || 'Okänd BLE-enhet';
      const actionSpan = document.createElement('span');
      actionSpan.className = 'muted-xs';
      actionSpan.textContent = 'Anslut →';
      btn.append(nameSpan, actionSpan);
      btn.addEventListener('click', () => {
        $('modal-ble-picker').classList.add('hidden');
        window.roburDesktop.selectBleDevice(d.deviceId);
      });
      listEl.appendChild(btn);
    });
  });
}
