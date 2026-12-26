/** Serves src/ and opens the app in the installed browser, with a fake desktop bridge. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll } from 'vitest';
import { installFakeDesktop } from './fake-desktop.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
};

let server;
let browser;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(SRC, new URL(req.url, 'http://x').pathname);
    if (!file.startsWith(SRC) || !fs.existsSync(file)) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': TYPES[path.extname(file)] }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // CI uses the browser that is already installed on the runner. The 3D world is drawn in
  // software there, so the tests need no graphics card.
  const executablePath = process.env.UI_BROWSER_PATH;
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  browser = await chromium.launch(
    executablePath
      ? { executablePath, args }
      : { channel: process.env.UI_BROWSER_CHANNEL || 'chrome', args }
  );
});
afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** `cfg.world` is the stored 3D setting; without it the app decides by itself. */
export async function openApp(cfg = {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => (cfg.dismissDialogs ? d.dismiss() : d.accept()));
  await page.addInitScript(installFakeDesktop, cfg);
  if (cfg.world) {
    await page.addInitScript((world) => {
      localStorage['robur.world3d'] ||= JSON.stringify(world);
    }, cfg.world);
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/renderer/index.html`);
  await page.waitForFunction(() => window.__calls?.some((c) => c[0] === 'checkForUpdate'));
  return { page, pageErrors };
}
