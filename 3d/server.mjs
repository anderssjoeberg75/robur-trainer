// Liten lokal webbserver för 3D-materialet. Lyssnar bara på den egna datorn.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.glb': 'model/gltf-binary' };
const START = `<!doctype html><html lang="sv"><meta charset="utf-8"><title>RoburIndoorCycling 3D</title><style>body{font:18px/1.6 system-ui;max-width:640px;margin:48px auto;padding:0 20px}</style>
<h1>RoburIndoorCycling 3D</h1><ul><li><a href="/nordmarken/"><strong>Nordmarken 3D (145,3 km)</strong></a> (ny 3D-värld med fjord, sjö, Stortoppen Alpe d'Huez &amp; 29,5 km Kalfjällsnedfart)</li>
<li><a href="/prototyp/">Körbar prototyp</a> (enkel stil, watt och FPS-mätare)</li>
<li>Realistisk scen, stillbild: <a href="/varld/?s=60&cam=back">skogsväg</a>, <a href="/varld/?s=1500&cam=side">närbild</a>, <a href="/varld/?s=2280&cam=high">sjö</a>, <a href="/varld/?s=1230&cam=back&light=1">solnedgång</a>, <a href="/varld/?s=4480&cam=pov&light=2">disig morgon</a></li>
<li><a href="/varld/studio.html?a=1.2&d=4&st=1&ph=1.6">Cykliststudio</a></li></ul>`;

export const start = port => new Promise((ok, fail) => {
  const server = http.createServer((req, res) => {
    let name;
    try { name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400).end(); return; }
    if (name === '/') { res.writeHead(200, { 'Content-Type': TYPES['.html'] }).end(START); return; }
    // Kartdatan delas med appen, resten av projektet serveras inte
    let file = name === '/src/core/nordmarken-data.js' ? path.join(ROOT, '..', name) : path.join(ROOT, name);
    const shared = file === path.join(ROOT, '..', 'src', 'core', 'nordmarken-data.js');
    if (name.endsWith('/')) file = path.join(file, 'index.html');
    if ((!shared && !file.startsWith(ROOT + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('Finns inte'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
  server.on('error', fail);
  server.listen(port, '127.0.0.1', () => ok(server));
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8130;
  await start(port);
  console.log(`Öppna http://localhost:${port} (avsluta med Ctrl+C)`);
}
