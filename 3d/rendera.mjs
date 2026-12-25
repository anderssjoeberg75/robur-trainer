// Renderar bildrutor ur en sida till ut/<namn>/0000.jpg och framåt.
//   node rendera.mjs <namn> "<query>" [--fran 0] [--till 1] [--fps 30] [--bredd 1280] [--hojd 720] [--gpu] [--studio]
// Rutor som redan finns hoppas över, så en avbruten körning kan fortsätta.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { start } from './server.mjs';

const { values: v, positionals: [name, query = ''] } = parseArgs({ allowPositionals: true, options: {
  fran: { type: 'string', default: '0' }, till: { type: 'string', default: '1' }, fps: { type: 'string', default: '30' },
  bredd: { type: 'string', default: '1280' }, hojd: { type: 'string', default: '720' }, gpu: { type: 'boolean', default: false }, studio: { type: 'boolean', default: false } } });
if (!name || !/^[\w-]+$/.test(name)) { console.error('Användning: node rendera.mjs <namn> "s=60&cam=back" --till 135'); process.exit(1); }

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ut', name);
fs.mkdirSync(out, { recursive: true });
const server = await start(0), base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: !v.gpu, args: v.gpu ? ['--ignore-gpu-blocklist'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: +v.bredd, height: +v.hojd } });
  const broken = new Promise((_, no) => page.on('pageerror', e => no(e)));
  await page.goto(`${base}/varld/${v.studio ? 'studio.html' : ''}?${query}`);
  await Promise.race([page.waitForFunction('window.rideReady', null, { timeout: 240000 }), broken]);
  if (v.studio) await page.screenshot({ path: path.join(out, '0000.jpg'), quality: 95, type: 'jpeg' });
  else {
    const t0 = Date.now(); let count = 0;
    for (let i = +v.fran; i < +v.till; i++) {
      const file = path.join(out, String(i).padStart(4, '0') + '.jpg');
      if (fs.existsSync(file)) continue;
      const data = await Promise.race([page.evaluate(t => grab(t), i / +v.fps), broken]);
      fs.writeFileSync(file + '.tmp', Buffer.from(data, 'base64')); fs.renameSync(file + '.tmp', file); count++;
    }
    console.log(`${name}: ${count} nya rutor, ${((Date.now() - t0) / 1000 / Math.max(count, 1)).toFixed(1)} s per ruta`);
  }
} catch (e) { failed = true; console.error(name, e.message); }
await browser.close(); server.close(); process.exitCode = failed ? 1 : 0;
