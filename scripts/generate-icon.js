import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrandPng, buildWindowsIcoFromPng } from '../src/main/icon-builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const png256 = generateBrandPng(256);
const ico = buildWindowsIcoFromPng(png256, 256);

// 1. Desktop Windows ICO & PNG
fs.mkdirSync(path.join(rootDir, 'build', 'appx'), { recursive: true });
fs.writeFileSync(path.join(rootDir, 'build', 'icon.ico'), ico);
fs.writeFileSync(path.join(rootDir, 'build', 'icon.png'), png256);

// 2. Microsoft Store AppX / MSIX required branded visual assets (no SampleAppx placeholders)
fs.writeFileSync(path.join(rootDir, 'build', 'appx', 'StoreLogo.png'), generateBrandPng(50));
fs.writeFileSync(path.join(rootDir, 'build', 'appx', 'Square44x44Logo.png'), generateBrandPng(44));
fs.writeFileSync(
  path.join(rootDir, 'build', 'appx', 'Square150x150Logo.png'),
  generateBrandPng(150)
);
fs.writeFileSync(
  path.join(rootDir, 'build', 'appx', 'Wide310x150Logo.png'),
  generateBrandPng(310, 150)
);

// 3. Renderer & PWA installable icons (192x192, 256x256, 512x512)
fs.writeFileSync(path.join(rootDir, 'src', 'renderer', 'icon.png'), png256);
fs.writeFileSync(path.join(rootDir, 'src', 'renderer', 'icon-192.png'), generateBrandPng(192));
fs.writeFileSync(path.join(rootDir, 'src', 'renderer', 'icon-512.png'), generateBrandPng(512));
