#!/usr/bin/env node
/** Draws the extension icons (a white "R" on a rounded gradient tile) using only node:zlib. */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension/icons');
const SIZES = [16, 48, 128];
const SAMPLES = 8; // Supersampling grid per pixel edge.
const TOP = [99, 102, 241];
const BOTTOM = [67, 56, 202];

// Shapes are defined on the unit square, y pointing down.
function insideTile(x, y) {
  const radius = 0.22;
  const dx = Math.max(Math.abs(x - 0.5) - (0.5 - radius), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (0.5 - radius), 0);
  return dx * dx + dy * dy <= radius * radius;
}

function insideLetter(x, y) {
  if (y < 0.2 || y > 0.8) return false;
  const stem = x >= 0.29 && x <= 0.42;
  // Bowl: a ring with straight top and bottom arms joining the stem.
  const cx = 0.53;
  const cy = 0.385;
  const outer = 0.185;
  const inner = 0.065;
  const reach = Math.hypot(Math.max(x - cx, 0), y - cy);
  const bowl = x >= 0.29 && reach <= outer && reach >= inner;
  // Leg: a slanted bar from the bowl to the baseline.
  const legCenter = 0.5 + (y - 0.5) * 0.55;
  const leg = y >= 0.5 && Math.abs(x - legCenter) <= 0.077;
  return stem || bowl || leg;
}

function renderRgba(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const total = SAMPLES * SAMPLES;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let tile = 0;
      let letter = 0;
      for (let s = 0; s < total; s += 1) {
        const x = (px + ((s % SAMPLES) + 0.5) / SAMPLES) / size;
        const y = (py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES) / size;
        if (!insideTile(x, y)) continue;
        tile += 1;
        if (insideLetter(x, y)) letter += 1;
      }
      if (tile === 0) continue;
      const offset = (py * size + px) * 4;
      const gradient = (py + 0.5) / size;
      const white = letter / tile;
      for (let c = 0; c < 3; c += 1) {
        const base = TOP[c] + (BOTTOM[c] - TOP[c]) * gradient;
        pixels[offset + c] = Math.round(base + (255 - base) * white);
      }
      pixels[offset + 3] = Math.round((tile / total) * 255);
    }
  }
  return pixels;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

export function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // Bit depth.
  header[9] = 6; // Color type: RGBA.
  const stride = size * 4;
  const scanlines = Buffer.alloc((stride + 1) * size); // Leading filter byte 0 on each row.
  for (let y = 0; y < size; y += 1) {
    rgba.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await mkdir(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, renderRgba(size));
  await writeFile(path.join(OUT_DIR, `icon-${size}.png`), png);
  console.log(`Wrote extension/icons/icon-${size}.png (${png.length} bytes)`);
}
