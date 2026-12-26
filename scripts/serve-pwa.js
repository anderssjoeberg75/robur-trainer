import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createLocalPwaServer } from '../src/main/local-pwa-server.js';

function launchSignedEdgeAppWindow(url) {
  if (process.argv.includes('--no-open')) return;

  if (process.platform === 'win32') {
    const edgeCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    const edgeExe = edgeCandidates.find((p) => fs.existsSync(p));
    if (edgeExe) {
      const child = spawn(edgeExe, [`--app=${url}`], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }
    const fallback = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
    });
    fallback.unref();
  }
}

const srv = await createLocalPwaServer({
  port: Number(process.env.ROBUR_PORT) || 0,
});

console.log(`⚡ RoburIndoorCycling (Smart App Control-säkert läge) körs på ${srv.url}`);
console.log('Stäng detta fönster när du har tränat klart.');
launchSignedEdgeAppWindow(srv.url);
