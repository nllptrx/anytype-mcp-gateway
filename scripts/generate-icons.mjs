import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

const PAPER = [0xf4, 0xef, 0xe6, 0xff];
const INK = [0x1c, 0x19, 0x17, 0xff];
const ACCENT = [0xc4, 0x5c, 0x26, 0xff];

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = row + 1 + x * 4;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
      raw[dst + 3] = rgba[src + 3];
    }
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function setPixel(buf, size, x, y, color) {
  if (x < 0 || y < 0 || x >= size || y >= size) {
    return;
  }
  const i = (y * size + x) * 4;
  buf[i] = color[0];
  buf[i + 1] = color[1];
  buf[i + 2] = color[2];
  buf[i + 3] = color[3];
}

function fill(buf, size, color) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      setPixel(buf, size, x, y, color);
    }
  }
}

function drawRoundRect(buf, size, x0, y0, x1, y1, r, color) {
  for (let x = x0 + r; x <= x1 - r; x++) {
    setPixel(buf, size, x, y0, color);
    setPixel(buf, size, x, y1, color);
    setPixel(buf, size, x, y0 + 1, color);
    setPixel(buf, size, x, y1 - 1, color);
  }
  for (let y = y0 + r; y <= y1 - r; y++) {
    setPixel(buf, size, x0, y, color);
    setPixel(buf, size, x1, y, color);
    setPixel(buf, size, x0 + 1, y, color);
    setPixel(buf, size, x1 - 1, y, color);
  }
}

function drawMark(size) {
  const buf = Buffer.alloc(size * size * 4);
  fill(buf, size, PAPER);
  const s = size / 32;
  drawRoundRect(buf, size, Math.round(5 * s), Math.round(5 * s), Math.round(21 * s), Math.round(21 * s), Math.round(3 * s), INK);
  drawRoundRect(buf, size, Math.round(11 * s), Math.round(11 * s), Math.round(27 * s), Math.round(27 * s), Math.round(3 * s), ACCENT);
  return buf;
}

const png32 = encodePng(32, 32, drawMark(32));
await writeFile("public/favicon.png", png32);

const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(1, 4);
const entry = Buffer.alloc(16);
entry[0] = 32;
entry[1] = 32;
entry[2] = 0;
entry[3] = 0;
entry.writeUInt16LE(1, 4);
entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(png32.length, 8);
entry.writeUInt32LE(22, 12);
await writeFile("public/favicon.ico", Buffer.concat([icoHeader, entry, png32]));

createWriteStream("/dev/null").end();
console.log("wrote public/favicon.png and public/favicon.ico");
