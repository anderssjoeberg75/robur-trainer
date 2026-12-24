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

describe('BLE Protocol Parsers & Encoders (Wahoo KICKR + Heart Rate)', () => {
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

  describe('Heart Rate Measurement (0x2A37)', () => {
    it('parses 8-bit heart rate and RR intervals', () => {
      // Flags: 0b00010110 (0x16) -> 8-bit HR, sensor contact detected, RR-interval present
      // HR: 148 bpm, RR1: 410 (400.39 ms)
      const bytes = new Uint8Array([0x16, 148, 0x9a, 0x01]);
      const parsed = parseHeartRateMeasurement(new DataView(bytes.buffer));
      expect(parsed.heartRateBpm).toBe(148);
      expect(parsed.contactDetected).toBe(true);
      expect(parsed.rrIntervalsMs.length).toBe(1);
      expect(parsed.rrIntervalsMs[0]).toBeCloseTo((410 / 1024) * 1000, 1);
    });

    it('parses 16-bit heart rate with energy expended skipped', () => {
      // Flags: 0b00011001 (0x19) -> 16-bit HR, energy expended present (2 bytes), RR present
      // HR: 172 (0x00ac), Energy: 500 (0x01f4), RR: 512 (500 ms)
      const bytes = new Uint8Array([0x19, 0xac, 0x00, 0xf4, 0x01, 0x00, 0x02]);
      const parsed = parseHeartRateMeasurement(bytes);
      expect(parsed.heartRateBpm).toBe(172);
      expect(parsed.rrIntervalsMs).toEqual([500]);
    });
  });

  describe('FTMS Indoor Bike Data (0x2AD2 - Wahoo KICKR)', () => {
    it('parses speed (when More Data bit 0 is 0), cadence (bit 2), and power (bit 6)', () => {
      // Flags: bit 0 = 0 (Speed present!), bit 2 = 1 (Cadence), bit 6 = 1 (Power) -> 0x0044
      // Speed: 3450 -> 34.50 km/h (0x0d7a)
      // Cadence: 180 -> 90.0 rpm (0x00b4, 0.5 resolution)
      // Power: 235 W (0x00eb)
      const bytes = new Uint8Array([
        0x44, 0x00,
        0x7a, 0x0d,
        0xb4, 0x00,
        0xeb, 0x00,
      ]);
      const parsed = parseIndoorBikeData(bytes);
      expect(parsed.speedKmh).toBeCloseTo(34.5, 2);
      expect(parsed.cadenceRpm).toBe(90);
      expect(parsed.powerWatts).toBe(235);
    });

    it('omits speed when More Data bit 0 is 1 and skips optional intermediate fields cleanly', () => {
      // Flags: bit 0 = 1 (NO speed), bit 2 = 1 (Cadence), bit 4 = 1 (Total Distance 24-bit), bit 6 = 1 (Power) -> 0x0055
      // Cadence: 170 -> 85 rpm (0x00aa)
      // Total Distance: 12500 m -> 0x0030d4 (LE: 0xd4, 0x30, 0x00)
      // Power: 197 W -> 0x00c5
      const bytes = new Uint8Array([
        0x55, 0x00,
        0xaa, 0x00,
        0xd4, 0x30, 0x00,
        0xc5, 0x00,
      ]);
      const parsed = parseIndoorBikeData(bytes);
      expect(parsed.speedKmh).toBeNull();
      expect(parsed.cadenceRpm).toBe(85);
      expect(parsed.distanceMeters).toBe(12500);
      expect(parsed.powerWatts).toBe(197);
    });
  });

  describe('Cycling Power Measurement (0x2A63 fallback)', () => {
    it('parses instantaneous power and crank revolution data with rollover cadence calculation', () => {
      // Flags: bit 5 = 1 (Crank Revolution Data Present) -> 0x0020
      // Power: 250 W (0x00fa), Crank revs: 100 (0x0064), Last event time: 2048 (0x0800)
      const pkt1 = parseCyclingPowerMeasurement(
        new Uint8Array([0x20, 0x00, 0xfa, 0x00, 0x64, 0x00, 0x00, 0x08])
      );
      expect(pkt1.powerWatts).toBe(250);
      expect(pkt1.crankRevolutions).toBe(100);

      // Next packet 2 seconds later (2048 + 2048 = 4096 -> 0x1000), 3 crank revs (103 -> 0x0067) => 90 rpm
      const pkt2 = parseCyclingPowerMeasurement(
        new Uint8Array([0x20, 0x00, 0xfc, 0x00, 0x67, 0x00, 0x00, 0x10])
      );
      const rpm = computeCadenceFromCrank(pkt1, pkt2);
      expect(rpm).toBeCloseTo(90, 1);

      // uint16 wraparound test: 65535 -> 2 (3 revs) over 2048 ticks (2.0s) => 90 rpm
      const wrapRpm = computeCadenceFromCrank(
        { crankRevolutions: 65535, lastCrankEventTime: 64512 },
        { crankRevolutions: 2, lastCrankEventTime: 1024 }
      );
      expect(wrapRpm).toBeCloseTo(90, 1);
    });
  });

  describe('FTMS & Wahoo KICKR Control Encoders', () => {
    it('encodes FTMS Request Control (0x00) and Start/Resume (0x07)', () => {
      expect(Array.from(encodeFtmsRequestControl())).toEqual([0x00]);
      expect(Array.from(encodeFtmsStartOrResume())).toEqual([0x07]);
    });

    it('encodes FTMS Set Target Power (0x05 + int16 LE) with safe clamping', () => {
      // 235 W = 0x00eb
      expect(Array.from(encodeFtmsTargetPower(235))).toEqual([0x05, 0xeb, 0x00]);
      expect(Array.from(encodeFtmsTargetPower(-50))).toEqual([0x05, 0x00, 0x00]);
      expect(Array.from(encodeFtmsTargetPower(2500))).toEqual([0x05, 0xd0, 0x07]); // clamped to 2000 W
    });

    it('encodes FTMS Indoor Bike Simulation parameters (0x11) for manual grade/slope mode', () => {
      // Grade 3.5% -> 350 (0.01% resolution, int16 LE: 0x015e)
      const frame = encodeFtmsIndoorBikeSimulation({ gradePercent: 3.5 });
      expect(frame[0]).toBe(0x11);
      expect(frame.byteLength).toBe(7);
      const view = new DataView(frame.buffer);
      expect(view.getInt16(3, true)).toBe(350);
    });

    it('encodes legacy Wahoo KICKR ERG target power (0x42 + uint16 LE)', () => {
      expect(Array.from(encodeWahooErgPower(200))).toEqual([0x42, 0xc8, 0x00]);
    });
  });
});
