// Fails when the files a browser downloads to run the registry grow past the
// budget. Measured: 424,017 bytes, 134,000 gzipped.
// Raise a budget deliberately, in the same change that needs it.

import { readFile, readdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const BUDGET = { raw: 466_000, gzip: 147_000 };
const dist = new URL("../dist/", import.meta.url);
const files = (await readdir(dist)).filter((name) => /\.(js|wasm)$/.test(name)).sort();

let raw = 0;
let gzip = 0;
for (const file of files) {
  const bytes = await readFile(new URL(file, dist));
  const packed = gzipSync(bytes, { level: 9 }).length;
  console.log(`${file.padEnd(22)} ${String(bytes.length).padStart(9)} ${String(packed).padStart(9)} gzip`);
  raw += bytes.length;
  gzip += packed;
}
console.log(`${"total".padEnd(22)} ${String(raw).padStart(9)} ${String(gzip).padStart(9)} gzip`);

const over = Object.entries({ raw, gzip }).filter(([kind, size]) => size > BUDGET[kind]);
for (const [kind, size] of over) console.error(`over budget: ${kind} ${size} > ${BUDGET[kind]}`);
if (over.length > 0) process.exit(1);
