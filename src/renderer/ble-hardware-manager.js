import {
  BLE_UUIDS,
  parseHeartRateMeasurement,
  parseIndoorBikeData,
  parseCyclingPowerMeasurement,
  computeCadenceFromCrank,
  encodeFtmsRequestControl,
  encodeFtmsStartOrResume,
  encodeFtmsTargetPower,
  encodeFtmsIndoorBikeSimulation,
  encodeWahooErgPower,
  encodeWahooUnlock,
} from '../core/ble-protocols.js';
import { estimateSpeedKmhFromWatts } from '../core/simulator.js';

/**
 * Web Bluetooth GATT Hardware Manager for Wahoo KICKR (FTMS 0x1826 + Cycling Power 0x1818)
 * and Heart Rate Monitors (0x180D), with serialized GATT write queue.
 */
export class BleHardwareManager {
  constructor({
    bluetooth = globalThis.navigator?.bluetooth,
    onTelemetry = () => {},
    onStatusChange = () => {},
  } = {}) {
    this.bluetooth = bluetooth;
    this.onTelemetry = onTelemetry;
    this.onStatusChange = onStatusChange;

    this.trainerDevice = null;
    this.trainerProtocol = null; // 'FTMS' | 'WAHOO_CPS' | 'CPS_READONLY'
    this.controlChar = null;
    this.hrDevice = null;

    this._writeQueue = Promise.resolve();
    this._prevCrankSample = null;
    this._lastSentErgWatts = null;

    this.liveTelemetry = {
      powerWatts: 0,
      cadenceRpm: null,
      speedKmh: 0,
      heartRateBpm: null,
    };
  }

  _enqueueControlWrite(uint8Frame) {
    if (!this.controlChar) return Promise.resolve();
    const char = this.controlChar;
    const task = async () => {
      if (typeof char.writeValueWithResponse === 'function') {
        await char.writeValueWithResponse(uint8Frame);
      } else {
        await char.writeValue(uint8Frame);
      }
    };
    this._writeQueue = this._writeQueue.then(task, task);
    return this._writeQueue;
  }

  async connectTrainer() {
    if (!this.bluetooth) {
      throw new Error('Bluetooth (Web Bluetooth / Windows BLE) är inte tillgängligt.');
    }

    const device = await this.bluetooth.requestDevice({
      filters: [
        { services: [BLE_UUIDS.FTMS_SERVICE] },
        { services: [BLE_UUIDS.CYCLING_POWER_SERVICE] },
        { namePrefix: 'KICKR' },
        { namePrefix: 'Wahoo' },
      ],
      optionalServices: [
        BLE_UUIDS.FTMS_SERVICE,
        BLE_UUIDS.CYCLING_POWER_SERVICE,
        BLE_UUIDS.HEART_RATE_SERVICE,
      ],
    });

    this.trainerDevice = device;
    device.addEventListener('gattserverdisconnected', () => {
      this.controlChar = null;
      this.trainerProtocol = null;
      this._lastSentErgWatts = null;
      this.onStatusChange({
        trainerConnected: false,
        trainerName: null,
        hrConnected: Boolean(this.hrDevice?.gatt?.connected),
        hrName: this.hrDevice?.name || null,
      });
    });

    const server = await device.gatt.connect();

    // 1. Prefer BLE FTMS (0x1826) — standard on Wahoo KICKR v4/v5/v6/CORE/SNAP/MOVE
    try {
      const ftms = await server.getPrimaryService(BLE_UUIDS.FTMS_SERVICE);
      const bikeDataChar = await ftms.getCharacteristic(BLE_UUIDS.INDOOR_BIKE_DATA);
      await bikeDataChar.startNotifications();
      bikeDataChar.addEventListener('characteristicvaluechanged', (evt) => {
        const parsed = parseIndoorBikeData(evt.target.value);
        if (parsed.powerWatts != null) this.liveTelemetry.powerWatts = parsed.powerWatts;
        if (parsed.cadenceRpm != null) this.liveTelemetry.cadenceRpm = Math.round(parsed.cadenceRpm);
        this.liveTelemetry.speedKmh =
          parsed.speedKmh != null && parsed.speedKmh > 0
            ? Number(parsed.speedKmh.toFixed(1))
            : Number(estimateSpeedKmhFromWatts(this.liveTelemetry.powerWatts).toFixed(1));
        if (parsed.heartRateBpm && !this.hrDevice?.gatt?.connected) {
          this.liveTelemetry.heartRateBpm = parsed.heartRateBpm;
        }
        this.onTelemetry({ ...this.liveTelemetry });
      });

      this.controlChar = await ftms.getCharacteristic(BLE_UUIDS.FTMS_CONTROL_POINT);
      await this.controlChar.startNotifications().catch(() => {});
      await this._enqueueControlWrite(encodeFtmsRequestControl());
      await this._enqueueControlWrite(encodeFtmsStartOrResume());
      this.trainerProtocol = 'FTMS';
    } catch {
      // 2. Fallback to Cycling Power Service (0x1818) + legacy Wahoo Trainer Control
      const cps = await server.getPrimaryService(BLE_UUIDS.CYCLING_POWER_SERVICE);
      const cpMeas = await cps.getCharacteristic(BLE_UUIDS.CYCLING_POWER_MEASUREMENT);
      await cpMeas.startNotifications();
      cpMeas.addEventListener('characteristicvaluechanged', (evt) => {
        const parsed = parseCyclingPowerMeasurement(evt.target.value);
        this.liveTelemetry.powerWatts = parsed.powerWatts;
        const rpm = computeCadenceFromCrank(this._prevCrankSample, parsed);
        if (rpm != null) this.liveTelemetry.cadenceRpm = Math.round(rpm);
        if (parsed.crankRevolutions != null) this._prevCrankSample = parsed;
        this.liveTelemetry.speedKmh = Number(
          estimateSpeedKmhFromWatts(parsed.powerWatts).toFixed(1)
        );
        this.onTelemetry({ ...this.liveTelemetry });
      });

      try {
        this.controlChar = await cps.getCharacteristic(BLE_UUIDS.WAHOO_TRAINER_CONTROL);
        await this.controlChar.startNotifications().catch(() => {});
        await this._enqueueControlWrite(encodeWahooUnlock());
        this.trainerProtocol = 'WAHOO_CPS';
      } catch {
        this.controlChar = null;
        this.trainerProtocol = 'CPS_READONLY';
      }
    }

    const status = {
      name: device.name || 'Wahoo KICKR',
      protocol: this.trainerProtocol,
    };

    this.onStatusChange({
      trainerConnected: true,
      trainerName: status.name,
      trainerProtocol: status.protocol,
      hrConnected: Boolean(this.hrDevice?.gatt?.connected),
      hrName: this.hrDevice?.name || null,
    });

    return status;
  }

  async connectHeartRate() {
    if (!this.bluetooth) {
      throw new Error('Bluetooth är inte tillgängligt.');
    }

    const device = await this.bluetooth.requestDevice({
      filters: [{ services: [BLE_UUIDS.HEART_RATE_SERVICE] }],
      optionalServices: [BLE_UUIDS.HEART_RATE_SERVICE],
    });

    this.hrDevice = device;
    device.addEventListener('gattserverdisconnected', () => {
      this.liveTelemetry.heartRateBpm = null;
      this.onStatusChange({
        trainerConnected: Boolean(this.trainerDevice?.gatt?.connected),
        trainerName: this.trainerDevice?.name || null,
        hrConnected: false,
        hrName: null,
      });
    });

    const server = await device.gatt.connect();
    const hrService = await server.getPrimaryService(BLE_UUIDS.HEART_RATE_SERVICE);
    const hrChar = await hrService.getCharacteristic(BLE_UUIDS.HEART_RATE_MEASUREMENT);
    await hrChar.startNotifications();
    hrChar.addEventListener('characteristicvaluechanged', (evt) => {
      const parsed = parseHeartRateMeasurement(evt.target.value);
      this.liveTelemetry.heartRateBpm = parsed.heartRateBpm;
      this.onTelemetry({ ...this.liveTelemetry, rrIntervalsMs: parsed.rrIntervalsMs });
    });

    this.onStatusChange({
      trainerConnected: Boolean(this.trainerDevice?.gatt?.connected),
      trainerName: this.trainerDevice?.name || null,
      hrConnected: true,
      hrName: device.name || 'Pulsmätare',
    });

    return { name: device.name || 'Pulsmätare' };
  }

  async setErgTargetWatts(watts) {
    if (!this.controlChar) return;
    const rounded = Math.max(0, Math.round(Number(watts) || 0));
    if (this._lastSentErgWatts === rounded) return;
    this._lastSentErgWatts = rounded;

    if (this.trainerProtocol === 'FTMS') {
      await this._enqueueControlWrite(encodeFtmsTargetPower(rounded));
    } else if (this.trainerProtocol === 'WAHOO_CPS') {
      await this._enqueueControlWrite(encodeWahooErgPower(rounded));
    }
  }

  async setManualResistancePercent(percent) {
    if (!this.controlChar) return;
    this._lastSentErgWatts = null;
    const pct = Math.max(0, Math.min(100, Number(percent) || 0));
    if (this.trainerProtocol === 'FTMS') {
      // Map 0..100% manual slider to -2% .. +12% simulated road slope on KICKR FTMS 0x11
      const gradePercent = -2 + (pct / 100) * 14;
      await this._enqueueControlWrite(encodeFtmsIndoorBikeSimulation({ gradePercent }));
    }
  }

  disconnectAll() {
    try {
      if (this.trainerDevice?.gatt?.connected) this.trainerDevice.gatt.disconnect();
    } catch {
      // ignore
    }
    try {
      if (this.hrDevice?.gatt?.connected) this.hrDevice.gatt.disconnect();
    } catch {
      // ignore
    }
  }
}
