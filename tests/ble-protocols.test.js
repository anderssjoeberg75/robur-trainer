import { describe, it, expect } from 'vitest';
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
} from '../src/core/ble-protocols.js';

describe('BLE Protocol Parsers & Encoders', () => {
  it('exposes standard GATT UUIDs for FTMS, Cycling Power, Wahoo Control, and Heart Rate', () => {
    expect(BLE_UUIDS.FTMS_SERVICE).toBe(0x1826);
    expect(BLE_UUIDS.INDOOR_BIKE_DATA).toBe(0x2ad2);
    expect(BLE_UUIDS.FTMS_CONTROL_POINT).toBe(0x2ad9);
    expect(BLE_UUIDS.CYCLING_POWER_SERVICE).toBe(0x1818);
    expect(BLE_UUIDS.CYCLING_POWER_MEASUREMENT).toBe(0x2a63);
    expect(BLE_UUIDS.HEART_RATE_SERVICE).toBe(0x180d);
    expect(BLE_UUIDS.HEART_RATE_MEASUREMENT).toBe(0x2a37);
    expect(BLE_UUIDS.WAHOO_TRAINER_CONTROL).toBe('a026e005-0a7d-4ab3-97fa-f1500f9feb8b');
  });

  it('parses 8-bit heart rate and RR intervals (0x2A37)', () => {
    const bytes = new Uint8Array([0x16, 148, 0x9a, 0x01]);
    const parsed = parseHeartRateMeasurement(new DataView(bytes.buffer));
    expect(parsed.heartRateBpm).toBe(148);
    expect(parsed.contactDetected).toBe(true);
    expect(parsed.rrIntervalsMs.length).toBe(1);
    expect(parsed.rrIntervalsMs[0]).toBeCloseTo((410 / 1024) * 1000, 1);
  });

  it('parses 16-bit heart rate with energy expended skipped (0x2A37)', () => {
    const bytes = new Uint8Array([0x19, 0xac, 0x00, 0xf4, 0x01, 0x00, 0x02]);
    const parsed = parseHeartRateMeasurement(bytes);
    expect(parsed.heartRateBpm).toBe(172);
    expect(parsed.rrIntervalsMs).toEqual([500]);
  });

  it('parses FTMS Indoor Bike Data speed, cadence, and power (0x2AD2)', () => {
    const bytes = new Uint8Array([0x44, 0x00, 0x7a, 0x0d, 0xb4, 0x00, 0xeb, 0x00]);
    const parsed = parseIndoorBikeData(bytes);
    expect(parsed.speedKmh).toBeCloseTo(34.5, 2);
    expect(parsed.cadenceRpm).toBe(90);
    expect(parsed.powerWatts).toBe(235);
  });

  it('omits FTMS speed when More Data bit 0 is 1 and skips optional fields cleanly', () => {
    const bytes = new Uint8Array([0x55, 0x00, 0xaa, 0x00, 0xd4, 0x30, 0x00, 0xc5, 0x00]);
    const parsed = parseIndoorBikeData(bytes);
    expect(parsed.speedKmh).toBeNull();
    expect(parsed.cadenceRpm).toBe(85);
    expect(parsed.distanceMeters).toBe(12500);
    expect(parsed.powerWatts).toBe(197);
  });

  it('parses Cycling Power Measurement (0x2A63) and rollover crank cadence', () => {
    const pkt1 = parseCyclingPowerMeasurement(
      new Uint8Array([0x20, 0x00, 0xfa, 0x00, 0x64, 0x00, 0x00, 0x08])
    );
    expect(pkt1.powerWatts).toBe(250);
    expect(pkt1.crankRevolutions).toBe(100);

    const pkt2 = parseCyclingPowerMeasurement(
      new Uint8Array([0x20, 0x00, 0xfc, 0x00, 0x67, 0x00, 0x00, 0x10])
    );
    expect(computeCadenceFromCrank(pkt1, pkt2)).toBeCloseTo(90, 1);

    const wrapRpm = computeCadenceFromCrank(
      { crankRevolutions: 65535, lastCrankEventTime: 64512 },
      { crankRevolutions: 2, lastCrankEventTime: 1024 }
    );
    expect(wrapRpm).toBeCloseTo(90, 1);
  });

  it('encodes FTMS Request Control (0x00) and Start/Resume (0x07)', () => {
    expect(Array.from(encodeFtmsRequestControl())).toEqual([0x00]);
    expect(Array.from(encodeFtmsStartOrResume())).toEqual([0x07]);
  });

  it('encodes FTMS Set Target Power (0x05 + int16 LE) with safe clamping', () => {
    expect(Array.from(encodeFtmsTargetPower(235))).toEqual([0x05, 0xeb, 0x00]);
    expect(Array.from(encodeFtmsTargetPower(-50))).toEqual([0x05, 0x00, 0x00]);
    expect(Array.from(encodeFtmsTargetPower(2500))).toEqual([0x05, 0xd0, 0x07]);
  });

  it('encodes FTMS Indoor Bike Simulation parameters (0x11) for manual slope mode', () => {
    const frame = encodeFtmsIndoorBikeSimulation({ gradePercent: 3.5 });
    expect(frame[0]).toBe(0x11);
    expect(frame.byteLength).toBe(7);
    expect(new DataView(frame.buffer).getInt16(3, true)).toBe(350);
  });

  it('encodes legacy Wahoo KICKR ERG target power (0x42 + uint16 LE)', () => {
    expect(Array.from(encodeWahooErgPower(200))).toEqual([0x42, 0xc8, 0x00]);
  });
});
