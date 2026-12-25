// Skapar om man.glb och kvinna.glb med ara3d (MakeHuman-data, CC0). Kör: npm run modeller
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { start } from '../server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), target = process.argv[2] ? path.resolve(process.argv[2]) : here;
const common = { outfit: 'none', top: 'none', bottom: 'none', underwear: true, hat: 'none', jacket: 'none', faceShapes: false, speechShapes: false, african: 0, asian: 0, caucasian: 1, modifiers: {}, weight: .3, proportions: .75 };
const people = {
  man: { name: 'a', seed: 1, gender: 1, age: .56, muscle: .62, height: .56, hair: 'short02', facialHair: 'none', shoes: 'shoes01', ...common },
  kvinna: { name: 'b', seed: 2, gender: 0, age: .54, muscle: .6, height: .55, breastSize: .4, hair: 'ponytail01', shoes: 'shoes05', ...common } };
fs.mkdirSync(target, { recursive: true });
const server = await start(0), browser = await chromium.launch();
try {
  const page = await browser.newPage(); page.on('pageerror', e => console.error(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/modeller/skapa.html`);
  await page.waitForFunction('window.rideReady', null, { timeout: 30000 });
  for (const [name, input] of Object.entries(people)) {
    const glb = await page.evaluate(async i => (await make(i, { animations: 'none', detail: 'high' })).glb, input);
    fs.writeFileSync(path.join(target, name + '.glb'), Buffer.from(glb, 'base64')); console.log(name + '.glb klar');
  }
} finally { await browser.close(); server.close(); }
