/**
 * Standard Bluetooth Low Energy (BLE) GATT UUIDs and binary frame parsers/encoders
 * for Wahoo KICKR (FTMS 0x1826 + Cycling Power 0x1818 + Wahoo ERG extension)
 * and Heart Rate Monitors (0x180D).
 */

export const BLE_UUIDS = Object.freeze({
  FTMS_SERVICE: 0x1826,
  INDOOR_BIKE_DATA: 0x2ad2,
  FTMS_CONTROL_POINT: 0x2ad9,
  FTMS_STATUS: 0x2ada,
  CYCLING_POWER_SERVICE: 0x1818,
  CYCLING_POWER_MEASUREMENT: 0x2a63,
  HEART_RATE_SERVICE: 0x180d,
  HEART_RATE_MEASUREMENT: 0x2a37,
  WAHOO_TRAINER_CONTROL: 'a026e005-0a7d-4ab3-97fa-f1500f9feb8b',
});

function toDataView(input) {
  if (input instanceof DataView) return input;
  if (ArrayBuffer.isView(input)) {
    return new DataView(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new DataView(input);
  }
  throw new TypeError('Expected DataView, TypedArray, or ArrayBuffer');
}

export function parseHeartRateMeasurement(input) {
  const view = toDataView(input);
  const flags = view.getUint8(0);
  const is16Bit = (flags & 0x01) !== 0;
  const sensorContactSupported = (flags & 0x04) !== 0;
  const contactDetected = sensorContactSupported ? (flags & 0x02) !== 0 : null;
  const energyExpendedPresent = (flags & 0x08) !== 0;
  const rrIntervalsPresent = (flags & 0x10) !== 0;

  let offset = 1;
  let heartRateBpm;
  if (is16Bit) {
    heartRateBpm = view.getUint16(offset, true);
    offset += 2;
  } else {
    heartRateBpm = view.getUint8(offset);
    offset += 1;
  }

  if (energyExpendedPresent && offset + 2 <= view.byteLength) {
    offset += 2;
  }

  const rrIntervalsMs = [];
  if (rrIntervalsPresent) {
    while (offset + 2 <= view.byteLength) {
      const rawRr = view.getUint16(offset, true);
      rrIntervalsMs.push((rawRr / 1024) * 1000);
      offset += 2;
    }
  }

  return {
    heartRateBpm,
    contactDetected,
    rrIntervalsMs,
  };
}

export function parseIndoorBikeData(input) {
  const view = toDataView(input);
  const flags = view.getUint16(0, true);
  let offset = 2;

  let speedKmh = null;
  // FTMS Spec: Bit 0 is "More Data". 0 = Instantaneous Speed IS present; 1 = omitted.
  if ((flags & 0x0001) === 0 && offset + 2 <= view.byteLength) {
    speedKmh = view.getUint16(offset, true) * 0.01;
    offset += 2;
  }

  // Bit 1: Average Speed present
  if ((flags & 0x0002) !== 0 && offset + 2 <= view.byteLength) {
    offset += 2;
  }

  let cadenceRpm = null;
  // Bit 2: Instantaneous Cadence (0.5 rpm resolution)
  if ((flags & 0x0004) !== 0 && offset + 2 <= view.byteLength) {
    cadenceRpm = view.getUint16(offset, true) * 0.5;
    offset += 2;
  }

  // Bit 3: Average Cadence
  if ((flags & 0x0008) !== 0 && offset + 2 <= view.byteLength) {
    offset += 2;
  }

  let distanceMeters = null;
  // Bit 4: Total Distance (uint24 LE in meters)
  if ((flags & 0x0010) !== 0 && offset + 3 <= view.byteLength) {
    distanceMeters =
      view.getUint8(offset) |
      (view.getUint8(offset + 1) << 8) |
      (view.getUint8(offset + 2) << 16);
    offset += 3;
  }

  let resistanceLevel = null;
  // Bit 5: Resistance Level (int16)
  if ((flags & 0x0020) !== 0 && offset + 2 <= view.byteLength) {
    resistanceLevel = view.getInt16(offset, true);
    offset += 2;
  }

  let powerWatts = null;
  // Bit 6: Instantaneous Power (int16 watts)
  if ((flags & 0x0040) !== 0 && offset + 2 <= view.byteLength) {
    powerWatts = Math.max(0, view.getInt16(offset, true));
    offset += 2;
  }

  // Bit 7: Average Power
  if ((flags & 0x0080) !== 0 && offset + 2 <= view.byteLength) {
    offset += 2;
  }

  let heartRateBpm = null;
  // Bit 8: Expended Energy (total uint16 + per hour uint16 + per min uint8 = 5 bytes)
  if ((flags & 0x0100) !== 0 && offset + 5 <= view.byteLength) {
    offset += 5;
  }
  // Bit 9: Heart Rate (uint8) if rebroadcast by trainer
  if ((flags & 0x0200) !== 0 && offset + 1 <= view.byteLength) {
    heartRateBpm = view.getUint8(offset);
  }

  return {
    speedKmh,
    cadenceRpm,
    distanceMeters,
    resistanceLevel,
    powerWatts,
    heartRateBpm,
  };
}

export function parseCyclingPowerMeasurement(input) {
  const view = toDataView(input);
  const flags = view.getUint16(0, true);
  const powerWatts = Math.max(0, view.getInt16(2, true));
  let offset = 4;

  // Bit 0: Pedal Power Balance Present (uint8)
  if ((flags & 0x0001) !== 0 && offset + 1 <= view.byteLength) {
    offset += 1;
  }
  // Bit 2: Accumulated Torque Present (uint16)
  if ((flags & 0x0004) !== 0 && offset + 2 <= view.byteLength) {
    offset += 2;
  }
  // Bit 4: Wheel Revolution Data Present (uint32 + uint16 = 6 bytes)
  if ((flags & 0x0010) !== 0 && offset + 6 <= view.byteLength) {
    offset += 6;
  }

  let crankRevolutions = null;
  let lastCrankEventTime = null;
  // Bit 5: Crank Revolution Data Present (uint16 revs + uint16 time in 1/1024s)
  if ((flags & 0x0020) !== 0 && offset + 4 <= view.byteLength) {
    crankRevolutions = view.getUint16(offset, true);
    lastCrankEventTime = view.getUint16(offset + 2, true);
  }

  return {
    powerWatts,
    crankRevolutions,
    lastCrankEventTime,
  };
}

export function computeCadenceFromCrank(prevSample, currSample) {
  if (
    !prevSample ||
    !currSample ||
    prevSample.crankRevolutions == null ||
    currSample.crankRevolutions == null ||
    prevSample.lastCrankEventTime == null ||
    currSample.lastCrankEventTime == null
  ) {
    return null;
  }
  const deltaRevs = (currSample.crankRevolutions - prevSample.crankRevolutions + 65536) % 65536;
  const deltaTicks =
    (currSample.lastCrankEventTime - prevSample.lastCrankEventTime + 65536) % 65536;
  if (deltaTicks === 0 || deltaRevs === 0) return null;
  const deltaSeconds = deltaTicks / 1024;
  const rpm = (deltaRevs / deltaSeconds) * 60;
  return rpm > 240 ? null : rpm;
}

export function encodeFtmsRequestControl() {
  return new Uint8Array([0x00]);
}

export function encodeFtmsStartOrResume() {
  return new Uint8Array([0x07]);
}

export function encodeFtmsTargetPower(watts) {
  const clamped = Math.max(0, Math.min(2000, Math.round(Number(watts) || 0)));
  const buf = new Uint8Array(3);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 0x05);
  view.setInt16(1, clamped, true);
  return buf;
}

export function encodeFtmsTargetResistance(levelPercent) {
  // FTMS Opcode 0x04: Set Target Resistance Level (uint8 / sint16 depending on trainer; FTMS v1.0 uses sint16 in 0.1 steps or uint8)
  const clamped = Math.max(0, Math.min(100, Math.round(Number(levelPercent) || 0)));
  return new Uint8Array([0x04, clamped]);
}

export function encodeFtmsIndoorBikeSimulation({
  windSpeedMps = 0,
  gradePercent = 0,
  crr = 0.004,
  cw = 0.51,
} = {}) {
  // FTMS Opcode 0x11: Set Indoor Bike Simulation Parameters
  // Wind speed: sint16 (0.001 m/s), Grade: sint16 (0.01 %), Crr: uint8 (0.0001), Cw: uint8 (0.01 kg/m)
  const buf = new Uint8Array(7);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 0x11);
  view.setInt16(1, Math.round(windSpeedMps * 1000), true);
  view.setInt16(3, Math.round(Math.max(-20, Math.min(25, gradePercent)) * 100), true);
  view.setUint8(5, Math.max(0, Math.min(255, Math.round(crr * 10000))));
  view.setUint8(6, Math.max(0, Math.min(255, Math.round(cw * 100))));
  return buf;
}

export function encodeWahooErgPower(watts) {
  // Legacy Wahoo KICKR Cycling Power Trainer Control opcode 0x42 + uint16 LE watts
  const clamped = Math.max(0, Math.min(2000, Math.round(Number(watts) || 0)));
  const buf = new Uint8Array(3);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 0x42);
  view.setUint16(1, clamped, true);
  return buf;
}

export function encodeWahooResistanceLevel(percent) {
  // Legacy Wahoo KICKR resistance mode opcode 0x41 + level 0..9
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const level = Math.max(0, Math.min(9, Math.round((clamped / 100) * 9)));
  return new Uint8Array([0x41, level]);
}

export function encodeWahooUnlock() {
  // Wahoo KICKR legacy unlock sequence (0x20, 0xEE, 0xFC)
  return new Uint8Array([0x20, 0xee, 0xfc]);
}
