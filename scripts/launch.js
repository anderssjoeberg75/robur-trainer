import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const electronExe = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronExe, ['.', ...process.argv.slice(2)], {
  cwd: rootDir,
  env,
  stdio: 'inherit',
  detached: false,
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
