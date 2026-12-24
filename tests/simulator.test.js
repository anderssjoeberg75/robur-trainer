import { describe, it, expect } from 'vitest';
import { TrainerSimulator } from '../src/core/simulator.js';

describe('TrainerSimulator (Wahoo KICKR + Heart Rate Simulator)', () => {
  it('converges power to ERG target watts and adapts heart rate smoothly over time', () => {
    const sim = new TrainerSimulator({
      ftpWatts: 200,
      restingHr: 55,
      maxHr: 185,
      jitterWatts: 0,
    });

    sim.setErgWatts(200);
    let sample;
    for (let i = 0; i < 60; i++) {
      sample = sim.tick(1);
    }

    expect(sample.powerWatts).toBeCloseTo(200, 0);
    expect(sample.cadenceRpm).toBeGreaterThanOrEqual(80);
    expect(sample.speedKmh).toBeGreaterThan(25);
    expect(sample.heartRateBpm).toBeGreaterThan(125);
    expect(sample.heartRateBpm).toBeLessThanOrEqual(185);
  });

  it('switches cleanly to manual resistance / slope mode and increases watts with higher resistance', () => {
    const sim = new TrainerSimulator({
      ftpWatts: 200,
      restingHr: 55,
      maxHr: 185,
      jitterWatts: 0,
    });

    sim.setManualResistancePercent(20);
    let lowSample;
    for (let i = 0; i < 15; i++) lowSample = sim.tick(1);

    sim.setManualResistancePercent(65);
    let highSample;
    for (let i = 0; i < 15; i++) highSample = sim.tick(1);

    expect(highSample.mode).toBe('resistance');
    expect(highSample.powerWatts).toBeGreaterThan(lowSample.powerWatts + 80);
  });
});
