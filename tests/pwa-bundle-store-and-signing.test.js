import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBrandPng } from '../src/main/icon-builder.js';
import { buildStaticPwaBundle } from '../src/main/pwa-static-builder.js';
import { resolveWindowsBuildPlan } from '../src/main/windows-signing-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('PWA Static Bundle, Microsoft Store AppX & Smart App Control Signing Pipeline', () => {
  let tmpOut;

  beforeEach(() => {
    tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'robur-dist-pwa-'));
  });

  afterEach(() => {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  });

  it('supports rectangular PNG generation for Microsoft Store Wide310x150Logo.png and PWA 192/512 icons', () => {
    const widePng = generateBrandPng(310, 150);
    // PNG magic header + IHDR width (bytes 16..19) and height (bytes 20..23)
    expect(widePng[0]).toBe(0x89);
    expect(widePng.readUInt32BE(16)).toBe(310);
    expect(widePng.readUInt32BE(20)).toBe(150);

    const icon192 = generateBrandPng(192);
    expect(icon192.readUInt32BE(16)).toBe(192);
    expect(icon192.readUInt32BE(20)).toBe(192);
  });

  it('builds a self-contained static PWA bundle without Node-only imports and with rewritten ./core/ paths', () => {
    const res = buildStaticPwaBundle({ outDir: tmpOut });
    expect(res.filesWritten).toBeGreaterThan(10);

    expect(fs.existsSync(path.join(tmpOut, '.nojekyll'))).toBe(true);
    expect(fs.existsSync(path.join(tmpOut, 'manifest.webmanifest'))).toBe(true);
    expect(fs.existsSync(path.join(tmpOut, 'sw.js'))).toBe(true);
    expect(fs.existsSync(path.join(tmpOut, 'icon-192.png'))).toBe(true);
    expect(fs.existsSync(path.join(tmpOut, 'icon-512.png'))).toBe(true);

    // Must not bundle Node-only strava-client.js (imports node:crypto)
    expect(fs.existsSync(path.join(tmpOut, 'core', 'strava-client.js'))).toBe(false);
    expect(fs.existsSync(path.join(tmpOut, 'core', 'workout-parser.js'))).toBe(true);

    const appJs = fs.readFileSync(path.join(tmpOut, 'app.js'), 'utf8');
    expect(appJs).not.toContain('../core/');
    expect(appJs).toContain('./core/workout-parser.js');

    const indexHtml = fs.readFileSync(path.join(tmpOut, 'index.html'), 'utf8');
    expect(indexHtml).toContain('https://app.roburformaai.app');
  });

  it('resolves electron-builder signing flags for Azure Trusted Signing, PFX CSC_LINK, Store AppX, and unsigned fallback', () => {
    // 1. Unsigned fallback (no secrets yet)
    const unsignedPlan = resolveWindowsBuildPlan({
      targets: ['nsis'],
      env: {},
    });
    expect(unsignedPlan.signingMode).toBe('unsigned');
    expect(unsignedPlan.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(unsignedPlan.cliArgs).toContain('-c.win.signExecutable=false');

    // 2. Microsoft Azure Artifact / Trusted Signing
    const azurePlan = resolveWindowsBuildPlan({
      targets: ['nsis'],
      env: {
        AZURE_TRUSTED_SIGNING_ENDPOINT: 'https://weu.codesigning.azure.net/',
        AZURE_CODE_SIGNING_ACCOUNT: 'robur-signing',
        AZURE_CERT_PROFILE: 'robur-public-trust',
        AZURE_PUBLISHER_NAME: 'Anders Sjöberg',
      },
    });
    expect(azurePlan.signingMode).toBe('azure-trusted-signing');
    expect(azurePlan.cliArgs).toContain(
      '-c.win.azureSignOptions.endpoint=https://weu.codesigning.azure.net/'
    );
    expect(azurePlan.cliArgs).toContain(
      '-c.win.azureSignOptions.codeSigningAccountName=robur-signing'
    );
    expect(azurePlan.cliArgs).not.toContain('-c.win.signExecutable=false');

    // 3. Standard PFX / CSC_LINK certificate
    const pfxPlan = resolveWindowsBuildPlan({
      targets: ['nsis'],
      env: {
        CSC_LINK: 'base64pfx==',
        CSC_KEY_PASSWORD: 'secret',
      },
    });
    expect(pfxPlan.signingMode).toBe('pfx-certificate');
    expect(pfxPlan.cliArgs).not.toContain('-c.win.signExecutable=false');

    // 4. Microsoft Store AppX partner overrides
    const storePlan = resolveWindowsBuildPlan({
      targets: ['appx'],
      env: {
        APPX_IDENTITY_NAME: '12345RoburformaAI.RoburTrainer',
        APPX_PUBLISHER: 'CN=11111111-2222-3333-4444-555555555555',
        APPX_PUBLISHER_DISPLAY_NAME: 'Anders Sjöberg',
      },
    });
    expect(storePlan.cliArgs).toContain('appx');
    expect(storePlan.cliArgs).toContain(
      '-c.appx.identityName=12345RoburformaAI.RoburTrainer'
    );
    expect(storePlan.cliArgs).toContain(
      '-c.appx.publisher=CN=11111111-2222-3333-4444-555555555555'
    );
  });

  it('configures package.json with appx Microsoft Store metadata and PWA build scripts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    expect(pkg.scripts['build:pwa']).toBeTruthy();
    expect(pkg.scripts['start:pwa']).toBeTruthy();
    expect(pkg.scripts['dist:store']).toBeTruthy();
    expect(pkg.build?.appx?.displayName).toBe('RoburIndoorCycling');
    expect(pkg.build?.appx?.applicationId).toBe('RoburIndoorCycling');
    expect(pkg.build?.appx?.identityName).toBe('AnderESjberg.RoburTrainer');
    expect(pkg.build?.appx?.publisher).toBe('CN=85CBC849-A8C8-425F-9995-57C2C992522D');
    expect(pkg.build?.appx?.publisherDisplayName).toBe('Ander E Sjöberg');
  });
});
