import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'rolldown/parseAst';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalPwaServer } from '../src/main/local-pwa-server.js';
import { buildStaticPwaBundle } from '../src/main/pwa-static-builder.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const filesIn = (dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-3d-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every module path a file asks for, static and dynamic. */
const importsOf = (code) => [
  ...parseAst(code).body.flatMap((n) => (n.source ? [n.source.value] : [])),
  ...[...code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
];

/** Follows imports from app.js, and fails on anything that is missing in the bundle. */
function reachable(dir, entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const spec of importsOf(fs.readFileSync(path.join(dir, entry), 'utf8'))) {
    expect(spec, `${entry} imports ${spec}`).toMatch(/^\.\.?\//);
    const target = path.posix.join(path.posix.dirname(entry), spec);
    expect(target.startsWith('..'), `${entry} -> ${spec} leaves the bundle`).toBe(false);
    expect(fs.existsSync(path.join(dir, target)), `${entry} -> ${spec}`).toBe(true);
    reachable(dir, target, seen);
  }
  return seen;
}

describe('Packaging of the 3D world', () => {
  it('keeps the strict security policy: only own files, no inline scripts or import map', () => {
    const html = read('src', 'renderer', 'index.html');
    expect(html).toContain("script-src 'self';");
    expect(html).not.toMatch(/unsafe-eval|blob:|importmap/);
    expect(html.match(/<script(?![^>]*\bsrc=)/g)).toBe(null);
  });

  it('puts the whole world in the PWA, with every import resolving inside it', () => {
    const outDir = tmpDir();
    buildStaticPwaBundle({ outDir });
    const modules = reachable(outDir, 'app.js');
    expect([...modules]).toContain('world3d/scene.js');
    expect([...modules]).toContain('world3d/three.js');
    expect([...modules]).toContain('core/nordmarken-ground.js');
    const world = filesIn(path.join(root, 'src/renderer/world3d'));
    expect(world.length).toBeGreaterThan(12);
    for (const f of world) expect(fs.existsSync(path.join(outDir, 'world3d', f)), f).toBe(true);
    // The model survives as it is, byte for byte
    expect(fs.readFileSync(path.join(outDir, 'world3d/assets/rider.bin')).equals(
      fs.readFileSync(path.join(root, 'src/renderer/world3d/assets/rider.bin'))
    )).toBe(true);
  });

  it('has every file that the rider model refers to, and none embedded', () => {
    const dir = path.join(root, 'src/renderer/world3d/assets');
    const model = JSON.parse(fs.readFileSync(path.join(dir, 'rider.gltf'), 'utf8'));
    for (const { uri } of [...model.buffers, ...model.images]) {
      expect(uri).not.toMatch(/^data:/);
      expect(fs.existsSync(path.join(dir, uri)), uri).toBe(true);
    }
  });

  it('works offline: the service worker knows every file in the PWA', () => {
    const outDir = tmpDir();
    buildStaticPwaBundle({ outDir });
    const sw = read('src', 'renderer', 'sw.js');
    const listed = new Set([...sw.matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]));
    const needed = filesIn(outDir).filter((f) => !/^(sw\.js|\.nojekyll)$|\.txt$/.test(f));
    expect(needed.filter((f) => !listed.has(f))).toEqual([]);
    expect([...listed].filter((f) => !fs.existsSync(path.join(outDir, f)))).toEqual([]);
  });

  it('gives the app, the lock file and the offline cache the same version', () => {
    const { version } = JSON.parse(read('package.json'));
    expect(JSON.parse(read('package-lock.json')).version).toBe(version);
    expect(read('src', 'renderer', 'sw.js')).toContain(`shell-v${version}'`);
  });

  it('serves the world from the local PWA server with the right types', async () => {
    const server = await createLocalPwaServer({ dataDir: tmpDir() });
    cleanup.push(() => server.close());
    for (const [file, type] of [
      ['/world3d/scene.js', 'text/javascript'],
      ['/core/nordmarken-data.js', 'text/javascript'],
      ['/world3d/assets/rider.gltf', 'model/gltf+json'],
      ['/world3d/assets/rider-skin.jpg', 'image/jpeg'],
      ['/world3d/assets/rider.bin', 'application/octet-stream'],
    ]) {
      const res = await fetch(server.url + file);
      expect(res.status, file).toBe(200);
      expect(res.headers.get('content-type'), file).toContain(type);
      await res.arrayBuffer();
    }
  });

  it('is included in the Windows app, and needs nothing from node_modules', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.build.files).toContain('src/**/*');
    expect(pkg.dependencies?.three).toBeUndefined();
  });
});
