import { afterEach, describe, expect, it } from 'vitest';
import { openApp } from './harness.js';

const ON = { enabled: true, quality: 'low', routeId: 'stortoppen-tur' };
let page;
let pageErrors;
let requests;

afterEach(async () => {
  await page?.close();
  expect(pageErrors).toEqual([]);
});

const FREE = 'Fri körning i Nordmarken';
async function openCockpit(cfg, workout = FREE) {
  ({ page, pageErrors } = await openApp(cfg));
  requests = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.locator('.workout-card', { hasText: workout }).locator('.btn-quick-ride').click();
  await page.waitForSelector('#view-cockpit.active');
}
const text = (sel) => page.textContent(sel);
const ready = () => page.waitForSelector('#world-stage[data-state=ready]', { timeout: 25_000 });
const started = () =>
  page.waitForFunction(() => document.querySelector('#ck-elapsed-time').textContent !== '00:00');
const connectTrainer = async () => {
  await page.click('#btn-connect-trainer');
  await page.waitForSelector('#dot-trainer.online');
};
const grades = () =>
  page.evaluate(() =>
    (window.__writes || [])
      .filter((w) => w[0] === 0x11)
      .map((w) => new DataView(new Uint8Array(w).buffer).getInt16(3, true) / 100)
  );
/** Moves the rider along the route without waiting for the kilometres. */
// Sent as text: the test runner would otherwise rewrite import() to its own function
const inWorld = (code) => page.evaluate(`import('/renderer/world.js').then((w) => { ${code} })`);
const rideAhead = (metres) => inWorld(`w.getWorldRide().nav.advance(${metres});`);

describe('3D world in the cockpit', () => {
  it('stays off without a graphics card and downloads nothing', async () => {
    await openCockpit({});
    expect(await page.getAttribute('#btn-world-toggle', 'aria-pressed')).toBe('false');
    expect(await page.isVisible('#res-controls-group')).toBe(true);
    expect(await page.isVisible('#world-stage')).toBe(false);
    expect(await page.isVisible('#sel-world-route')).toBe(false);
    expect(requests.filter((u) => u.includes('world3d'))).toEqual([]);
  });

  it('turns on and off, remembers the choice and gives the manual resistance back', async () => {
    await openCockpit({ world: { ...ON, enabled: false } });
    await connectTrainer();
    await page.click('#btn-world-toggle');
    await ready();
    expect(await page.locator('#world-stage canvas').count()).toBe(1);
    expect(await page.isVisible('#res-controls-group')).toBe(false);
    expect(await page.isVisible('#road-controls-group')).toBe(true);
    // Something is really drawn: many different colours, not one flat surface
    const colours = await inWorld(`
      const scene = w.getWorldScene();
      scene.render(0.016);
      const gl = scene.renderer.getContext();
      const px = new Uint8Array(4 * 64 * 64);
      gl.readPixels(gl.drawingBufferWidth / 2 - 32, gl.drawingBufferHeight / 2 - 32, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return new Set(Array.from({ length: 4096 }, (_, i) => px.slice(i * 4, i * 4 + 3).join())).size;
    `);
    expect(colours).toBeGreaterThan(60);

    await page.click('#btn-start-pause');
    await started();
    await page.click('#btn-world-toggle');
    expect(await page.locator('#world-stage canvas').count()).toBe(0);
    expect(await text('#ck-target-watts')).toBe('Motstånd 25%');
    expect(await page.isVisible('#res-controls-group')).toBe(true);
    // 25 % manual load is a 1.5 % grade on the KICKR, as before
    await page.waitForFunction(() => {
      const last = (window.__writes || []).at(-1);
      return last?.[0] === 0x11 && last[3] === 150;
    });
    expect(await page.evaluate(() => JSON.parse(localStorage['robur.world3d']).enabled)).toBe(false);
  });

  it('changes graphics quality without disturbing the ride', async () => {
    await openCockpit({ world: ON });
    await ready();
    await page.selectOption('#sel-world-quality', 'medium');
    await page.waitForSelector('#world-stage[data-state=loading]');
    await ready();
    expect(await page.locator('#world-stage canvas').count()).toBe(1);
    expect(await page.evaluate(() => JSON.parse(localStorage['robur.world3d']).quality)).toBe('medium');
  });

  it('lets the KICKR follow the road in free riding, and shows the grade', async () => {
    await openCockpit({ world: ON });
    await connectTrainer();
    await page.click('#btn-start-pause');
    await started();
    await page.waitForFunction(() => (window.__writes || []).some((w) => w[0] === 0x11));
    expect((await grades()).at(-1)).toBeGreaterThan(5); // Stortoppen is steep from the start
    expect(await text('#ck-target-watts')).toMatch(/^Lutning \d+,\d %$/);
    expect(await text('#world-road')).toContain('Stortoppen');
    expect(await page.isDisabled('#sel-world-route')).toBe(true);
    // Over the top and down Kalfjällsvägen: the grade turns negative by itself
    await rideAhead(13800 + 2500);
    await page.waitForFunction(() => /Kalfjällsvägen/.test(document.querySelector('#world-road').textContent));
    await page.waitForFunction(
      () => new DataView(new Uint8Array(window.__writes.at(-1)).buffer).getInt16(3, true) < 0,
      null,
      { timeout: 20_000 }
    );
  });

  it('leaves ERG alone although the road climbs', async () => {
    await openCockpit({ world: ON }, 'Sweet Start');
    await connectTrainer();
    await page.click('#btn-start-pause');
    await started();
    await page.waitForFunction(() => window.__writes.some((w) => w[0] === 0x05));
    await page.waitForTimeout(1500);
    expect(await grades()).toEqual([]);
    expect(await text('#ck-target-watts')).toMatch(/^\d+ W$/);
    expect(await page.isVisible('#erg-controls-group')).toBe(true);
    expect(await text('#world-grade')).toMatch(/\d/);
  });

  it('chooses the route before the start and the way in a junction', async () => {
    await openCockpit({ world: ON });
    await page.selectOption('#sel-world-route', 'r1');
    expect(await text('#world-road')).toBe('Fjordvägen');
    expect(await page.isVisible('#world-junction')).toBe(false);
    await page.click('#btn-start-pause');
    await started();
    await rideAhead(10_800 - 300);
    await page.waitForSelector('#world-junction:not(.hidden)');
    expect(await page.locator('#world-junction button').count()).toBeGreaterThan(1);
    const chosen = () => page.getAttribute('#world-junction button[aria-pressed=true]', 'data-turn');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    expect(await chosen()).toBe('right');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    expect(await chosen()).toBe('left');
    await page.click('#world-junction button[data-turn=right]');
    expect(await chosen()).toBe('right');
    const road = await inWorld('return w.getWorldRide().nav.junction.options.at(-1).road;');
    await rideAhead(400);
    await page.waitForFunction((r) => document.querySelector('#world-road').textContent === r, road);
  });

  it('keeps every control reachable with the world in the background', async () => {
    await openCockpit({ world: ON });
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 700]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      const dock = await page.locator('.dock').boundingBox();
      const bar = await page.locator('.trainer-control-bar').boundingBox();
      expect(bar.y + bar.height, `${width}x${height}`).toBeLessThanOrEqual(dock.y);
      await page.locator('#btn-finish-ride').click({ trial: true });
      await page.locator('#btn-world-toggle').click({ trial: true });
    }
  });

  it('continues without 3D when the world cannot be loaded', async () => {
    ({ page, pageErrors } = await openApp({ world: ON }));
    await page.route('**/rider.gltf', (r) => r.abort());
    await page.locator('.workout-card', { hasText: FREE }).locator('.btn-quick-ride').click();
    await page.waitForFunction(() => /utan 3D/.test(document.querySelector('#toast-bar').textContent), null, { timeout: 25_000 });
    expect(await page.getAttribute('#btn-world-toggle', 'aria-pressed')).toBe('false');
    await page.click('#btn-start-pause');
    await started();
    expect(await text('#ck-target-watts')).toBe('Motstånd 25%');
  });
});
