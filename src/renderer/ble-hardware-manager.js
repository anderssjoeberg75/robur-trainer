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
  encodeWahooResistanceLevel,
  encodeWahooUnlock,
} from '../core/ble-protocols.js';
import { estimateSpeedKmhFromWatts } from '../core/simulator.js';

/**
 * Web Bluetooth GATT Hardware Manager for Wahoo KICKR (FTMS 0x1826 + Cycling Power 0x1818)
 * and Heart Rate Monitors (0x180D), with serialized GATT write queue, generation-counter
 * pause/load-release protection, FTMS read-only support, and auto-reconnect for both sensors.
 */
export class BleHardwareManager {
  constructor({
    bluetooth = globalThis.navigator?.bluetooth,
    onTelemetry = () => {},
    onStatusChange = () => {},
    onControlWarning = () => {},
    onTrainerUnexpectedDisconnect = () => {},
    onHrDisconnect = () => {},
    onReconnectFailed = () => {},
    autoReconnect = false,
  } = {}) {
    this.bluetooth = bluetooth;
    this.onTelemetry = onTelemetry;
    this.onStatusChange = onStatusChange;
    this.onControlWarning = onControlWarning;
    this.onTrainerUnexpectedDisconnect = onTrainerUnexpectedDisconnect;
    this.onHrDisconnect = onHrDisconnect;
    this.onReconnectFailed = onReconnectFailed;
    this.autoReconnect = autoReconnect;

    this.trainerDevice = null;
    this.trainerProtocol = null; // 'FTMS' | 'FTMS_READONLY' | 'WAHOO_CPS' | 'CPS_READONLY'
    this.controlChar = null;
    this.hrDevice = null;

    this._writeQueue = Promise.resolve();
    this._controlGen = 0;
    this._cmdSeq = 0;
    this._regaining = false;
    this._controlDeniedWarned = false;
    this._rejectedCommands = 0;
    this._warnedRejectedOps = new Set();
    this.riderWeightKg = 78;
    this._hasDeviceSpeed = false;
    this._prevCrankSample = null;
    this._lastCrankAdvanceMs = 0;
    this._lastTelemetryMs = 0;
    this._lastHrMs = 0;
    this._lastSentErgWatts = null;
    this._lastSentResistancePct = null;
    this._lastSentGradePct = null;
    this._consecutiveControlFailures = 0;
    this._manualDisconnect = false;
    this._reconnectTimer = null;
    this._hrReconnectTimer = null;
    this._trainerDisconnectListener = null;
    this._hrDisconnectListener = null;

    this.liveTelemetry = {
      powerWatts: 0,
      cadenceRpm: null,
      speedKmh: 0,
      heartRateBpm: null,
    };
  }

  get canControl() {
    return Boolean(
      this.controlChar &&
        (this.trainerProtocol === 'FTMS' || this.trainerProtocol === 'WAHOO_CPS')
    );
  }

  get lastTelemetryTimestampMs() {
    return this._lastTelemetryMs;
  }

  get lastHrTimestampMs() {
    return this._lastHrMs;
  }

  _warnRejected(opCode) {
    if (this._warnedRejectedOps.has(opCode)) return;
    this._warnedRejectedOps.add(opCode);
    const label =
      opCode === 0x05
        ? 'Trainern stöder inte effektstyrning (ERG).'
        : 'Trainern stöder inte motståndsstyrning.';
    this.onControlWarning(label);
  }

  _emitStatus() {
    const trainerConnected = Boolean(this.trainerDevice?.gatt?.connected && this.trainerProtocol);
    const hrConnected = Boolean(this.hrDevice?.gatt?.connected);
    this.onStatusChange({
      trainerConnected,
      trainerName: trainerConnected ? this.trainerDevice?.name || 'Wahoo KICKR' : null,
      trainerProtocol: trainerConnected ? this.trainerProtocol : null,
      canControl: trainerConnected ? this.canControl : false,
      hrConnected,
      hrName: hrConnected ? this.hrDevice?.name || 'Pulsmätare' : null,
    });
  }

  _enqueueControlWrite(uint8Frame, isStale = () => false) {
    if (!this.controlChar) return Promise.resolve();
    const char = this.controlChar;
    const task = async () => {
      if (isStale()) return; // A newer setpoint replaced this one while it was queued (#66)
      if (typeof char.writeValueWithResponse === 'function') {
        await char.writeValueWithResponse(uint8Frame);
      } else {
        await char.writeValue(uint8Frame);
      }
    };
    const next = this._writeQueue.then(task, task);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async _setupTrainerGatt(device) {
    const server = await device.gatt.connect();
    if (this.trainerDevice !== device) return null;
    this._controlDeniedWarned = false;
    this._regaining = false;
    this._rejectedCommands = 0;
    this._warnedRejectedOps = new Set();
    this._hasDeviceSpeed = false;

    this._controlGen += 1;
    this._lastSentErgWatts = null;
    this._lastSentResistancePct = null;
    this._lastSentGradePct = null;
    this._prevCrankSample = null;
    this._lastCrankAdvanceMs = 0;
    this.controlChar = null;
    this.trainerProtocol = null;

    let ftmsTelemetryOk = false;

    // 1a. Try FTMS telemetry (0x1826 -> 0x2AD2) independently of control (#58)
    try {
      const ftms = await server.getPrimaryService(BLE_UUIDS.FTMS_SERVICE);
      const bikeDataChar = await ftms.getCharacteristic(BLE_UUIDS.INDOOR_BIKE_DATA);
      await bikeDataChar.startNotifications();
      bikeDataChar.addEventListener('characteristicvaluechanged', (evt) => {
        if (this.trainerDevice !== device) return;
        const nowMs = Date.now();
        this._lastTelemetryMs = nowMs;
        const parsed = parseIndoorBikeData(evt.target.value);
        if (parsed.powerWatts != null) this.liveTelemetry.powerWatts = parsed.powerWatts;
        if (parsed.cadenceRpm != null) this.liveTelemetry.cadenceRpm = Math.round(parsed.cadenceRpm);
        if (parsed.speedKmh != null && parsed.speedKmh > 0) {
          this._hasDeviceSpeed = true;
          this.liveTelemetry.speedKmh = Number(parsed.speedKmh.toFixed(1));
        } else if (parsed.speedKmh != null || !this._hasDeviceSpeed) {
          this.liveTelemetry.speedKmh = Number(
            estimateSpeedKmhFromWatts(this.liveTelemetry.powerWatts, this.riderWeightKg).toFixed(1)
          );
        }
        if (parsed.heartRateBpm && !this.hrDevice?.gatt?.connected) {
          this.liveTelemetry.heartRateBpm = parsed.heartRateBpm;
          this._lastHrMs = nowMs;
        }
        this.onTelemetry({ ...this.liveTelemetry });
      });
      ftmsTelemetryOk = true;

      // 1b. FTMS Control Point (0x2AD9) is optional (#58)
      try {
        this.controlChar = await ftms.getCharacteristic(BLE_UUIDS.FTMS_CONTROL_POINT);
        await this.controlChar.startNotifications().catch(() => {});
        if (typeof this.controlChar.addEventListener === 'function') {
          this.controlChar.addEventListener('characteristicvaluechanged', (evt) => {
            if (this.trainerDevice !== device || !evt?.target?.value) return;
            const v = evt.target.value;
            const bytes =
              v instanceof DataView
                ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
                : ArrayBuffer.isView(v)
                  ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
                  : new Uint8Array(0);
            if (bytes.length >= 3 && bytes[0] === 0x80 && [0x05, 0x11].includes(bytes[1])) {
              if (bytes[2] === 0x01) {
                this._rejectedCommands = 0;
              } else if (bytes[2] >= 0x02 && bytes[2] <= 0x04) {
                this._rejectedCommands += 1;
                if (bytes[2] === 0x04) {
                  this._lastSentErgWatts = null; // temporary failure: retry next tick (#103)
                  this._lastSentResistancePct = null;
                  this._lastSentGradePct = null;
                }
                if (this._rejectedCommands === 3 || bytes[2] === 0x02) {
                  this._warnRejected(bytes[1]);
                }
                return;
              }
            }
            if (bytes.length >= 3 && bytes[0] === 0x80 && bytes[2] === 0x05) {
              this._controlGen += 1;
              this._lastSentErgWatts = null;
              this._lastSentResistancePct = null;
              this._lastSentGradePct = null;
              // The control request (0x00) or Start (0x07) itself was denied: retrying at once
              // would answer every denial with two new commands (#65).
              if (bytes[1] === 0x00 || bytes[1] === 0x07) {
                if (!this._controlDeniedWarned) {
                  this._controlDeniedWarned = true;
                  this.onControlWarning(
                    'KICKR nekar styrning — troligen styrs den av ett annat program. Stäng det och anslut igen.'
                  );
                }
                return;
              }
              if (this._regaining) return;
              this._regaining = true;
              void this._enqueueControlWrite(encodeFtmsRequestControl())
                .then(() => this._enqueueControlWrite(encodeFtmsStartOrResume()))
                .catch(() => {})
                .finally(() => {
                  this._regaining = false;
                });
            }
          });
        }
        await this._enqueueControlWrite(encodeFtmsRequestControl());
        await this._enqueueControlWrite(encodeFtmsStartOrResume());
        this.trainerProtocol = 'FTMS';
      } catch {
        this.controlChar = null;
      }
    } catch {
      ftmsTelemetryOk = false;
    }

    // 2. If FTMS control wasn't available, check Cycling Power Service (0x1818) + Wahoo Control
    if (!this.trainerProtocol) {
      try {
        const cps = await server.getPrimaryService(BLE_UUIDS.CYCLING_POWER_SERVICE);
        if (!ftmsTelemetryOk) {
          const cpMeas = await cps.getCharacteristic(BLE_UUIDS.CYCLING_POWER_MEASUREMENT);
          await cpMeas.startNotifications();
          cpMeas.addEventListener('characteristicvaluechanged', (evt) => {
            if (this.trainerDevice !== device) return;
            const nowMs = Date.now();
            this._lastTelemetryMs = nowMs;
            const parsed = parseCyclingPowerMeasurement(evt.target.value);
            this.liveTelemetry.powerWatts = parsed.powerWatts;
            const rpm = computeCadenceFromCrank(this._prevCrankSample, parsed);
            if (rpm != null) {
              this.liveTelemetry.cadenceRpm = Math.round(rpm);
              this._lastCrankAdvanceMs = nowMs;
            } else if (this._lastCrankAdvanceMs > 0 && nowMs - this._lastCrankAdvanceMs > 2500) {
              this.liveTelemetry.cadenceRpm = 0;
            }
            if (
              parsed.crankRevolutions != null &&
              (!this._prevCrankSample ||
                parsed.crankRevolutions !== this._prevCrankSample.crankRevolutions)
            ) {
              this._prevCrankSample = parsed;
              if (!this._lastCrankAdvanceMs) this._lastCrankAdvanceMs = nowMs;
            }
            this.liveTelemetry.speedKmh = Number(
              estimateSpeedKmhFromWatts(parsed.powerWatts, this.riderWeightKg).toFixed(1)
            );
            this.onTelemetry({ ...this.liveTelemetry });
          });
        }

        try {
          this.controlChar = await cps.getCharacteristic(BLE_UUIDS.WAHOO_TRAINER_CONTROL);
          await this.controlChar.startNotifications().catch(() => {});
          await this._enqueueControlWrite(encodeWahooUnlock());
          this.trainerProtocol = 'WAHOO_CPS';
        } catch {
          this.controlChar = null;
          this.trainerProtocol = ftmsTelemetryOk ? 'FTMS_READONLY' : 'CPS_READONLY';
        }
      } catch (cpsErr) {
        if (ftmsTelemetryOk) {
          this.controlChar = null;
          this.trainerProtocol = 'FTMS_READONLY';
        } else {
          throw cpsErr;
        }
      }
    }

    this._lastTelemetryMs = Date.now();
    const status = {
      name: device.name || 'Wahoo KICKR',
      protocol: this.trainerProtocol,
      canControl: this.canControl,
    };

    this._emitStatus();
    return status;
  }

  _scheduleReconnect(device, attempt = 0) {
    if (!this.autoReconnect || this._manualDisconnect || this.trainerDevice !== device) return;
    const fastDelaysMs = [1000, 2000, 4000, 8000];
    const delayMs = attempt < fastDelaysMs.length ? fastDelaysMs[attempt] : 15_000;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(async () => {
      if (this._manualDisconnect || this.trainerDevice !== device) return;
      try {
        await this._setupTrainerGatt(device);
      } catch {
        if (attempt + 1 === fastDelaysMs.length) {
          this.onReconnectFailed('trainer');
        }
        this._scheduleReconnect(device, attempt + 1);
      }
    }, delayMs);
  }

  async _setupHrGatt(device) {
    const server = await device.gatt.connect();
    if (this.hrDevice !== device) return null;
    const hrService = await server.getPrimaryService(BLE_UUIDS.HEART_RATE_SERVICE);
    const hrChar = await hrService.getCharacteristic(BLE_UUIDS.HEART_RATE_MEASUREMENT);
    await hrChar.startNotifications();
    hrChar.addEventListener('characteristicvaluechanged', (evt) => {
      if (this.hrDevice !== device) return;
      this._lastHrMs = Date.now();
      const parsed = parseHeartRateMeasurement(evt.target.value);
      this.liveTelemetry.heartRateBpm = parsed.heartRateBpm;
      this.onTelemetry({ ...this.liveTelemetry, rrIntervalsMs: parsed.rrIntervalsMs });
    });

    this._lastHrMs = Date.now();
    this._emitStatus();
    return { name: device.name || 'Pulsmätare' };
  }

  _scheduleHrReconnect(device, attempt = 0) {
    if (!this.autoReconnect || this._manualDisconnect || this.hrDevice !== device) return;
    const fastDelaysMs = [1000, 2000, 4000, 8000];
    const delayMs = attempt < fastDelaysMs.length ? fastDelaysMs[attempt] : 15_000;
    clearTimeout(this._hrReconnectTimer);
    this._hrReconnectTimer = setTimeout(async () => {
      if (this._manualDisconnect || this.hrDevice !== device) return;
      try {
        await this._setupHrGatt(device);
      } catch {
        if (attempt + 1 === fastDelaysMs.length) {
          this.onReconnectFailed('hr');
        }
        this._scheduleHrReconnect(device, attempt + 1);
      }
    }, delayMs);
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

    this._manualDisconnect = false;
    clearTimeout(this._reconnectTimer);

    if (this.trainerDevice && this.trainerDevice !== device) {
      const prev = this.trainerDevice;
      if (this._trainerDisconnectListener && typeof prev.removeEventListener === 'function') {
        prev.removeEventListener('gattserverdisconnected', this._trainerDisconnectListener);
      }
      this.trainerDevice = null;
      try {
        if (prev.gatt?.connected) prev.gatt.disconnect();
      } catch {
        // ignore
      }
    }

    if (this._trainerDisconnectListener && typeof device.removeEventListener === 'function') {
      device.removeEventListener('gattserverdisconnected', this._trainerDisconnectListener);
    }

    this.trainerDevice = device;
    this._trainerDisconnectListener = () => {
      if (this.trainerDevice !== device) return;
      this._controlGen += 1;
      this.controlChar = null;
      this.trainerProtocol = null;
      this._lastSentErgWatts = null;
      this._lastSentResistancePct = null;
      this._lastSentGradePct = null;
      this.liveTelemetry.powerWatts = 0;
      this.liveTelemetry.cadenceRpm = 0;
      this.liveTelemetry.speedKmh = 0;
      if (!this.hrDevice?.gatt?.connected) {
        this.liveTelemetry.heartRateBpm = null;
      }
      this.onTelemetry({ ...this.liveTelemetry });
      this._emitStatus();
      if (!this._manualDisconnect) {
        this.onTrainerUnexpectedDisconnect();
        this._scheduleReconnect(device, 0);
      }
    };
    device.addEventListener('gattserverdisconnected', this._trainerDisconnectListener);

    try {
      return await this._setupTrainerGatt(device);
    } catch (err) {
      if (typeof device.removeEventListener === 'function') {
        device.removeEventListener('gattserverdisconnected', this._trainerDisconnectListener);
      }
      this.trainerDevice = null;
      this.trainerProtocol = null;
      this.controlChar = null;
      try {
        if (device.gatt?.connected) device.gatt.disconnect();
      } catch {
        // ignore
      }
      this._emitStatus();
      throw err;
    }
  }

  async connectHeartRate() {
    if (!this.bluetooth) {
      throw new Error('Bluetooth är inte tillgängligt.');
    }

    const device = await this.bluetooth.requestDevice({
      filters: [{ services: [BLE_UUIDS.HEART_RATE_SERVICE] }],
      optionalServices: [BLE_UUIDS.HEART_RATE_SERVICE],
    });

    this._manualDisconnect = false;
    clearTimeout(this._hrReconnectTimer);

    if (this.hrDevice && this.hrDevice !== device) {
      const prevHr = this.hrDevice;
      if (this._hrDisconnectListener && typeof prevHr.removeEventListener === 'function') {
        prevHr.removeEventListener('gattserverdisconnected', this._hrDisconnectListener);
      }
      this.hrDevice = null;
      try {
        if (prevHr.gatt?.connected) prevHr.gatt.disconnect();
      } catch {
        // ignore
      }
    }

    if (this._hrDisconnectListener && typeof device.removeEventListener === 'function') {
      device.removeEventListener('gattserverdisconnected', this._hrDisconnectListener);
    }

    this.hrDevice = device;
    this._hrDisconnectListener = () => {
      if (this.hrDevice !== device) return;
      this.liveTelemetry.heartRateBpm = null;
      this._lastHrMs = 0;
      this.onTelemetry({ ...this.liveTelemetry });
      this._emitStatus();
      if (!this._manualDisconnect) {
        this.onHrDisconnect();
        this._scheduleHrReconnect(device, 0);
      }
    };
    device.addEventListener('gattserverdisconnected', this._hrDisconnectListener);

    try {
      return await this._setupHrGatt(device);
    } catch (err) {
      if (typeof device.removeEventListener === 'function') {
        device.removeEventListener('gattserverdisconnected', this._hrDisconnectListener);
      }
      this.hrDevice = null;
      try {
        if (device.gatt?.connected) device.gatt.disconnect();
      } catch {
        // ignore
      }
      this._emitStatus();
      throw err;
    }
  }

  async setErgTargetWatts(watts) {
    if (!this.controlChar || !this.canControl) return;
    const rounded = Math.max(0, Math.round(Number(watts) || 0));
    if (this._lastSentErgWatts === rounded) return;
    this._lastSentResistancePct = null;
    this._lastSentGradePct = null;
    const gen = this._controlGen;
    const seq = ++this._cmdSeq;
    const isStale = () => seq !== this._cmdSeq;

    try {
      if (this.trainerProtocol === 'FTMS') {
        await this._enqueueControlWrite(encodeFtmsTargetPower(rounded), isStale);
      } else if (this.trainerProtocol === 'WAHOO_CPS') {
        await this._enqueueControlWrite(encodeWahooErgPower(rounded), isStale);
      }
      if (gen === this._controlGen && !isStale()) {
        this._lastSentErgWatts = rounded;
      }
      this._consecutiveControlFailures = 0;
    } catch (err) {
      if (gen === this._controlGen && !isStale()) {
        this._lastSentErgWatts = null;
      }
      this._consecutiveControlFailures += 1;
      if (this._consecutiveControlFailures === 3) {
        this.onControlWarning('KICKR svarar inte på effektstyrning (ERG) just nu.');
      }
      throw err;
    }
  }

  async setManualResistancePercent(percent) {
    if (!this.controlChar || !this.canControl) return;
    const pct = Math.round(Math.max(0, Math.min(100, Number(percent) || 0)));
    if (this._lastSentResistancePct === pct) return;
    this._lastSentErgWatts = null;
    this._lastSentGradePct = null;
    const gen = this._controlGen;
    const seq = ++this._cmdSeq;
    const isStale = () => seq !== this._cmdSeq;

    try {
      if (this.trainerProtocol === 'FTMS') {
        const gradePercent = -2 + (pct / 100) * 14;
        await this._enqueueControlWrite(encodeFtmsIndoorBikeSimulation({ gradePercent }), isStale);
      } else if (this.trainerProtocol === 'WAHOO_CPS') {
        await this._enqueueControlWrite(encodeWahooResistanceLevel(pct), isStale);
      }
      if (gen === this._controlGen && !isStale()) {
        this._lastSentResistancePct = pct;
      }
      this._consecutiveControlFailures = 0;
    } catch (err) {
      if (gen === this._controlGen && !isStale()) {
        this._lastSentResistancePct = null;
        this._lastSentGradePct = null;
      }
      this._consecutiveControlFailures += 1;
      if (this._consecutiveControlFailures === 3) {
        this.onControlWarning('KICKR svarar inte på motståndsstyrning just nu.');
      }
      throw err;
    }
  }

  /** Free riding in the 3D world: the trainer simulates the grade of the road under the rider. */
  async setRoadGradePercent(gradePercent) {
    if (!this.controlChar || !this.canControl) return;
    const grade = Math.round((Number(gradePercent) || 0) * 10) / 10;
    if (this._lastSentGradePct === grade) return;
    if (this.trainerProtocol === 'WAHOO_CPS') {
      // The older protocol has no grade command here: use the matching resistance step
      await this.setManualResistancePercent(((grade + 2) / 14) * 100);
      return;
    }
    this._lastSentErgWatts = null;
    this._lastSentResistancePct = null;
    const gen = this._controlGen;
    const seq = ++this._cmdSeq;
    const isStale = () => seq !== this._cmdSeq;

    try {
      await this._enqueueControlWrite(
        encodeFtmsIndoorBikeSimulation({ gradePercent: grade }),
        isStale
      );
      if (gen === this._controlGen && !isStale()) this._lastSentGradePct = grade;
      this._consecutiveControlFailures = 0;
    } catch (err) {
      if (gen === this._controlGen && !isStale()) this._lastSentGradePct = null;
      this._consecutiveControlFailures += 1;
      if (this._consecutiveControlFailures === 3) {
        this.onControlWarning('KICKR svarar inte på lutningsstyrning just nu.');
      }
      throw err;
    }
  }

  async releaseLoad() {
    this._cmdSeq += 1;
    this._controlGen += 1;
    this._lastSentErgWatts = null;
    this._lastSentResistancePct = null;
    this._lastSentGradePct = null;
    if (!this.controlChar || !this.canControl) return;
    try {
      if (this.trainerProtocol === 'FTMS') {
        await this._enqueueControlWrite(encodeFtmsIndoorBikeSimulation({ gradePercent: 0 }));
      } else if (this.trainerProtocol === 'WAHOO_CPS') {
        await this._enqueueControlWrite(encodeWahooErgPower(50));
      }
    } catch {
      // ignore disconnect race during pause/teardown
    }
  }

  disconnectAll() {
    this._manualDisconnect = true;
    this._controlGen += 1;
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._hrReconnectTimer);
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
