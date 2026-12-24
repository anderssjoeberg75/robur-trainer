import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrandPng, buildWindowsIcoFromPng } from '../src/main/icon-builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const png = generateBrandPng(256);
const ico = buildWindowsIcoFromPng(png, 256);

fs.mkdirSync(path.join(rootDir, 'build'), { recursive: true });
fs.writeFileSync(path.join(rootDir, 'build', 'icon.ico'), ico);
fs.writeFileSync(path.join(rootDir, 'build', 'icon.png'), png);
fs.writeFileSync(path.join(rootDir, 'src', 'renderer', 'icon.png'), png);

console.log('Generated build/icon.ico and src/renderer/icon.png');
