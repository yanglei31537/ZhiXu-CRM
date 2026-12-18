// Reuse the existing brand's vector source; no new runtime or downloaded asset.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const directory = new URL('../desktop/assets/', import.meta.url);
const svg = await readFile(new URL('../public/favicon.svg', import.meta.url));
const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = await Promise.all(sizes.map(size => sharp(svg, { density: 768 }).resize(size, size).png().toBuffer()));
const header = Buffer.alloc(6 + images.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = header.length;
for (let i = 0; i < images.length; i++) {
  const entry = 6 + i * 16;
  header[entry] = header[entry + 1] = sizes[i] === 256 ? 0 : sizes[i];
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(images[i].length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += images[i].length;
}
await mkdir(directory, { recursive: true });
await writeFile(new URL('zhixu.png', directory), images.at(-1));
await writeFile(new URL('zhixu.ico', directory), Buffer.concat([header, ...images]));
console.log('Generated ZhiXu desktop icons from public/favicon.svg (16–256 px).');
