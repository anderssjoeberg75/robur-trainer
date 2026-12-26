import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Generates an RGBA PNG brand icon or banner for RoburIndoorCycling (dark navy squircle,
 * emerald/cyan power ring, and golden lightning bolt). Supports both square (size x size)
 * and rectangular (width x height, e.g. 310x150 Microsoft Store wide tile) dimensions.
 */
export function generateBrandPng(width = 256, height = width) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  const cx = width / 2;
  const cy = height / 2;
  const minDim = Math.min(width, height);
  const halfW = width * 0.46;
  const halfH = height * 0.44;
  const cornerR = minDim * 0.21;

  // Lightning bolt polygon centered on (cx, cy) scaled by minDim
  const bolt = [
    [0.56, 0.16],
    [0.31, 0.53],
    [0.48, 0.53],
    [0.42, 0.84],
    [0.69, 0.46],
    [0.52, 0.46],
  ].map(([nx, ny]) => [cx + (nx - 0.5) * minDim, cy + (ny - 0.5) * minDim]);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // PNG filter type 0 (None)

    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;

      // Rounded-rectangle SDF
      const qx = Math.abs(x - cx) - (halfW - cornerR);
      const qy = Math.abs(y - cy) - (halfH - cornerR);
      const dist =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        cornerR;

      if (dist > 1.0) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const edgeAlpha = dist > -1.0 ? Math.round(((1.0 - dist) / 2.0) * 255) : 255;

      // Dark navy gradient background
      const grad = y / height;
      let r = Math.round(14 + (1 - grad) * 14);
      let g = Math.round(22 + (1 - grad) * 22);
      let b = Math.round(40 + (1 - grad) * 28);

      // Subtle emerald-cyan power ring
      const ringDist = Math.abs(Math.hypot(x - cx, y - cy) - minDim * 0.36);
      if (ringDist < minDim * 0.022) {
        const t = x / width;
        r = Math.round(16 * (1 - t) + 6 * t);
        g = Math.round(185 * (1 - t) + 182 * t);
        b = Math.round(129 * (1 - t) + 212 * t);
      }

      // Golden lightning bolt
      if (pointInPolygon(x + 0.5, y + 0.5, bolt)) {
        r = 251;
        g = 191;
        b = 36;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = edgeAlpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Wraps a PNG buffer inside a Windows Vista/10/11 .ICO container.
 */
export function buildWindowsIcoFromPng(pngBuffer, size = 256) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type 1 = ICO
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0);
  entry.writeUInt8(size >= 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2); // Palette count
  entry.writeUInt8(0, 3); // Reserved
  entry.writeUInt16LE(1, 4); // Color planes
  entry.writeUInt16LE(32, 6); // 32 bpp
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(6 + 16, 12); // Offset = 22

  return Buffer.concat([header, entry, pngBuffer]);
}
