/** Textures painted at start: nothing to download, no licences to track. */
import * as THREE from './three.js';

export function randomFrom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function canvas(w, h, draw) {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  draw(el.getContext('2d'), w, h);
  return el;
}

function texture(el, { repeat = false, srgb = true, anisotropy = 4 } = {}) {
  const t = new THREE.CanvasTexture(el);
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = anisotropy;
  return t;
}

/** Tileable noise in 0..1, several octaves. */
function tileNoise(size, cells, octaves, seed) {
  const rnd = randomFrom(seed);
  const out = new Float32Array(size * size);
  let amp = 1;
  let sum = 0;
  for (let o = 0; o < octaves; o++, cells *= 2, amp *= 0.55) {
    const g = Float32Array.from({ length: cells * cells }, rnd);
    sum += amp;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x / size) * cells;
        const v = (y / size) * cells;
        const i = Math.floor(u);
        const k = Math.floor(v);
        const f = (u - i) ** 2 * (3 - 2 * (u - i));
        const h = (v - k) ** 2 * (3 - 2 * (v - k));
        const at = (a, b) => g[((k + b) % cells) * cells + ((i + a) % cells)];
        const top = at(0, 0) + (at(1, 0) - at(0, 0)) * f;
        const low = at(0, 1) + (at(1, 1) - at(0, 1)) * f;
        out[y * size + x] += amp * (top + (low - top) * h);
      }
    }
  }
  return out.map((v) => v / sum);
}

/** Red: coarse patches, green: fine grain. Multiplied onto the ground colour. */
export function groundDetailTexture() {
  const size = 256;
  const coarse = tileNoise(size, 6, 5, 11);
  const fine = tileNoise(size, 48, 3, 23);
  const el = canvas(size, size, (c) => {
    const img = c.createImageData(size, size);
    for (let i = 0; i < size * size; i++) {
      img.data[i * 4] = coarse[i] * 255;
      img.data[i * 4 + 1] = fine[i] * 255;
      img.data[i * 4 + 2] = 128;
      img.data[i * 4 + 3] = 255;
    }
    c.putImageData(img, 0, 0);
  });
  return texture(el, { repeat: true, srgb: false, anisotropy: 8 });
}

/** Ripples for the water surface. */
export function waterNormalTexture() {
  const size = 256;
  const h = tileNoise(size, 8, 5, 41);
  const el = canvas(size, size, (c) => {
    const img = c.createImageData(size, size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const at = (a, b) => h[((y + b + size) % size) * size + ((x + a + size) % size)];
        const dx = (at(-1, 0) - at(1, 0)) * 5;
        const dy = (at(0, -1) - at(0, 1)) * 5;
        const len = Math.hypot(dx, dy, 1);
        const i = (y * size + x) * 4;
        img.data[i] = (dx / len) * 127 + 128;
        img.data[i + 1] = (dy / len) * 127 + 128;
        img.data[i + 2] = (1 / len) * 127 + 128;
        img.data[i + 3] = 255;
      }
    }
    c.putImageData(img, 0, 0);
  });
  return texture(el, { repeat: true, srgb: false, anisotropy: 8 });
}

/** 8 m wide, 12 m long piece of road: gravel edge, edge lines, dashed centre line. */
export function roadTexture() {
  const el = canvas(512, 768, (c, w, h) => {
    const rnd = randomFrom(5);
    const m = w / 8;
    c.fillStyle = '#6f6a5e';
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#4b4d50';
    c.fillRect(0.75 * m, 0, 6.5 * m, h);
    for (let i = 0; i < 26000; i++) {
      const v = Math.floor(rnd() * 90 + 45);
      c.fillStyle = `rgba(${v},${v},${v - 4},${0.1 + rnd() * 0.25})`;
      c.fillRect(rnd() * w, rnd() * h, 1 + rnd() * 2, 1 + rnd() * 2);
    }
    // Darker wheel tracks
    for (const x of [2.1, 3.3, 4.7, 5.9]) {
      const g = c.createLinearGradient((x - 0.35) * m, 0, (x + 0.35) * m, 0);
      g.addColorStop(0, 'rgba(25,26,28,0)');
      g.addColorStop(0.5, 'rgba(25,26,28,.22)');
      g.addColorStop(1, 'rgba(25,26,28,0)');
      c.fillStyle = g;
      c.fillRect((x - 0.35) * m, 0, 0.7 * m, h);
    }
    const line = (x, y0, y1) => {
      c.fillStyle = 'rgba(222,222,214,.86)';
      c.fillRect((x - 0.06) * m, y0 * h, 0.12 * m, (y1 - y0) * h);
    };
    line(1.05, 0, 1);
    line(6.95, 0, 1);
    line(4, 0.1, 0.35);
  });
  const t = texture(el, { repeat: true, anisotropy: 16 });
  t.wrapS = THREE.RepeatWrapping;
  return t;
}

/** A drooping spruce branch with needles, stem at the left edge. */
export function spruceBranchTexture() {
  const el = canvas(256, 128, (c, w, h) => {
    const rnd = randomFrom(9);
    const needles = (x0, y0, x1, y1, len) => {
      const n = Math.hypot(x1 - x0, y1 - y0) * 0.9;
      const a = Math.atan2(y1 - y0, x1 - x0);
      for (let i = 0; i < n; i++) {
        const t = i / n;
        const x = x0 + (x1 - x0) * t;
        const y = y0 + (y1 - y0) * t;
        const l = len * (1 - 0.5 * t) * (0.7 + rnd() * 0.6);
        const g = 70 + rnd() * 55;
        c.strokeStyle = `rgb(${g * 0.7},${g},${g * 0.56})`;
        c.lineWidth = 1.5;
        for (const s of [-1, 1]) {
          const b = a + s * (0.75 + rnd() * 0.5);
          c.beginPath();
          c.moveTo(x, y);
          c.lineTo(x + Math.cos(b) * l, y + Math.sin(b) * l);
          c.stroke();
        }
      }
    };
    c.strokeStyle = '#4a3a2c';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(0, h / 2);
    c.lineTo(w * 0.9, h / 2);
    c.stroke();
    for (let i = 1; i < 15; i++) {
      const x = (i / 15) * w * 0.9;
      const reach = h * 0.5 * (1 - (i / 15) * 0.75);
      for (const s of [-1, 1]) needles(x, h / 2, x + reach * 0.75, h / 2 + s * reach * 0.86, 10);
    }
    needles(0, h / 2, w * 0.96, h / 2, 13);
  });
  return texture(el);
}

/** A loose cluster of birch leaves. */
export function leafClusterTexture() {
  const el = canvas(192, 192, (c, w) => {
    const rnd = randomFrom(31);
    for (let i = 0; i < 210; i++) {
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd()) * w * 0.44;
      const g = 95 + rnd() * 75;
      c.save();
      c.translate(w / 2 + Math.cos(a) * r, w / 2 + Math.sin(a) * r);
      c.rotate(rnd() * 6.3);
      c.fillStyle = `rgb(${g * 0.7},${g * 0.9},${g * 0.38})`;
      c.beginPath();
      c.ellipse(0, 0, 8.5, 5.4, 0, 0, 6.3);
      c.fill();
      c.restore();
    }
  });
  return texture(el);
}

export function birchBarkTexture() {
  const el = canvas(64, 256, (c, w, h) => {
    const rnd = randomFrom(17);
    c.fillStyle = '#cfcbc0';
    c.fillRect(0, 0, w, h);
    for (let i = 0; i < 60; i++) {
      c.fillStyle = `rgba(40,36,32,${0.3 + rnd() * 0.6})`;
      c.fillRect(rnd() * w, rnd() * h, 6 + rnd() * 20, 1 + rnd() * 3);
    }
  });
  return texture(el, { repeat: true });
}

export function grassTexture() {
  const el = canvas(128, 128, (c, w, h) => {
    const rnd = randomFrom(3);
    for (let i = 0; i < 48; i++) {
      const x = w * (0.5 + (rnd() + rnd() - 1) * 0.42);
      const top = h * (0.05 + (Math.abs(x / w - 0.5) + rnd() * 0.6) * 0.8);
      const lean = (rnd() - 0.5) * w * 0.5;
      const g = 95 + rnd() * 75;
      c.fillStyle = `rgb(${g * (0.68 + rnd() * 0.24)},${g * 0.86},${g * 0.42})`;
      c.beginPath();
      c.moveTo(x - 1.8, h);
      c.quadraticCurveTo(x, h * 0.6, x + lean, top);
      c.quadraticCurveTo(x + 1.5, h * 0.6, x + 1.8, h);
      c.fill();
    }
  });
  return texture(el);
}

/** Road sign with one or two lines of text. */
export function signTexture(big, small, { back = '#1f4f9a', fore = '#ffffff', w = 256, h = 160 } = {}) {
  const el = canvas(w, h, (c) => {
    c.fillStyle = fore;
    c.fillRect(0, 0, w, h);
    c.fillStyle = back;
    c.fillRect(6, 6, w - 12, h - 12);
    c.fillStyle = fore;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.font = `bold ${Math.round(h * 0.46)}px "Segoe UI", Arial, sans-serif`;
    c.fillText(big, w / 2, small ? h * 0.38 : h * 0.52, w - 24);
    if (small) {
      c.font = `${Math.round(h * 0.2)}px "Segoe UI", Arial, sans-serif`;
      c.fillText(small, w / 2, h * 0.78, w - 24);
    }
  });
  return texture(el, { anisotropy: 8 });
}
