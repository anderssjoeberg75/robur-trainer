import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrandPng } from './icon-builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

const NODE_ONLY_CORE_FILES = new Set(['strava-client.js']);

/**
 * Builds a self-contained static PWA directory (`dist-pwa/`) ready for GitHub Pages
 * or any HTTPS web host so RoburIndoorCycling installs on any computer via Edge/Chrome
 * without triggering Windows 11 Smart App Control.
 */
export function buildStaticPwaBundle({
  rootDir = DEFAULT_ROOT,
  outDir = path.join(DEFAULT_ROOT, 'dist-pwa'),
} = {}) {
  const rendererDir = path.join(rootDir, 'src', 'renderer');
  const coreDir = path.join(rootDir, 'src', 'core');
  const outCoreDir = path.join(outDir, 'core');

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outCoreDir, { recursive: true });

  let filesWritten = 0;

  // 1. Copy all renderer files, rewriting ../core/ -> ./core/ and browser CSP
  for (const entry of fs.readdirSync(rendererDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const srcPath = path.join(rendererDir, entry.name);
    const dstPath = path.join(outDir, entry.name);

    if (entry.name.endsWith('.js')) {
      const rewritten = fs
        .readFileSync(srcPath, 'utf8')
        .replace(/from\s+['"]\.\.\/core\//g, "from './core/");
      fs.writeFileSync(dstPath, rewritten, 'utf8');
    } else if (entry.name === 'index.html') {
      const html = fs
        .readFileSync(srcPath, 'utf8')
        .replace(
          "connect-src 'self';",
          "connect-src 'self' https://app.roburformaai.app https://www.strava.com;"
        );
      fs.writeFileSync(dstPath, html, 'utf8');
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
    filesWritten += 1;
  }

  // Ensure PWA icons exist even if scripts/generate-icon.js wasn't run beforehand
  for (const [fileName, size] of [
    ['icon.png', 256],
    ['icon-192.png', 192],
    ['icon-512.png', 512],
  ]) {
    const iconDest = path.join(outDir, fileName);
    if (!fs.existsSync(iconDest)) {
      fs.writeFileSync(iconDest, generateBrandPng(size));
      filesWritten += 1;
    }
  }

  // 2. Copy browser-compatible ES modules from src/core/
  for (const entry of fs.readdirSync(coreDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    if (NODE_ONLY_CORE_FILES.has(entry.name)) continue;
    fs.copyFileSync(
      path.join(coreDir, entry.name),
      path.join(outCoreDir, entry.name)
    );
    filesWritten += 1;
  }

  // 3. Disable Jekyll filtering on GitHub Pages
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
  filesWritten += 1;

  return { outDir, filesWritten };
}
