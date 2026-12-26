import { buildStaticPwaBundle } from '../src/main/pwa-static-builder.js';

const res = buildStaticPwaBundle();
console.log(`Built installable PWA bundle (${res.filesWritten} files) -> ${res.outDir}`);
