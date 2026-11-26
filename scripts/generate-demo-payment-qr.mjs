import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { toQR } from "toqr";

// Design fixture generation only. Uses the already-installed encoder; no new
// application dependency, payment payload, provider request or image decoder.
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([size, name, data, crc]);
}
function png(text) {
  const matrix = toQR(text, 0);
  const modules = Math.sqrt(matrix.length);
  if (!Number.isInteger(modules)) throw new Error("Invalid demo QR matrix.");
  const scale = 8, border = 4, side = (modules + border * 2) * scale;
  const pixels = Buffer.alloc((side + 1) * side, 255);
  for (let y = 0; y < side; y++) {
    pixels[y * (side + 1)] = 0;
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - border, my = Math.floor(y / scale) - border;
      if (mx >= 0 && my >= 0 && mx < modules && my < modules && matrix[my * modules + mx]) {
        pixels[y * (side + 1) + x + 1] = 0;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0); header.writeUInt32BE(side, 4); header[8] = 8;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}
for (const [name, method] of [["gcash-qr.png", "GCASH"], ["qr-ph-qr.png", "QR PH"]]) {
  const bytes = png(`OAK SPORTS ACADEMY DEMO - NOT FOR PAYMENT - ${method}`);
  for (const folder of ["../apps/mobile/assets/payments/", "../apps/web/public/images/payments/"]) {
    const directory = new URL(folder, import.meta.url);
    mkdirSync(directory, { recursive: true });
    writeFileSync(new URL(name, directory), bytes);
  }
  console.log(`Wrote synthetic ${name} (plain text only).`);
}
