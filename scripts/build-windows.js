import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWindowsBuildPlan } from '../src/main/windows-signing-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const rawArgs = process.argv.slice(2);
const targetIdx = rawArgs.indexOf('--target');
const targets =
  targetIdx >= 0
    ? rawArgs.slice(targetIdx + 1).filter((a) => !a.startsWith('-'))
    : ['nsis'];

const plan = resolveWindowsBuildPlan({
  targets: targets.length > 0 ? targets : ['nsis'],
  env: process.env,
});

console.log(
  `[RoburIndoorCycling Windows Build] targets=${plan.targets.join(',')} signingMode=${plan.signingMode}`
);

const builderBin = path.join(
  rootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
);

const result = spawnSync(builderBin, plan.cliArgs, {
  cwd: rootDir,
  env: plan.env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

process.exit(result.status ?? 1);
