#!/usr/bin/env node
// Decode (with --decode) and validate the real Tauri icon binaries.
// Icons are stored as .b64 in git for text-only pushes; the decoded
// icon.png/icon.ico must exist and parse before a Windows build.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const iconsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "icons");
const decode = process.argv.includes("--decode");

for (const name of ["icon.png", "icon.ico"]) {
  const target = join(iconsDir, name);
  const encoded = `${target}.b64`;
  if (decode) {
    if (!existsSync(encoded)) throw new Error(`missing ${name}.b64`);
    writeFileSync(target, Buffer.from(readFileSync(encoded, "utf8").replace(/\s/g, ""), "base64"));
  }
  if (!existsSync(target)) {
    throw new Error(`${name} missing — run: node scripts/check-icons.mjs --decode`);
  }
}

const png = readFileSync(join(iconsDir, "icon.png"));
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
if (png.length < 24 || !png.subarray(0, 8).equals(pngSignature) || png.toString("ascii", 12, 16) !== "IHDR") {
  throw new Error("icon.png is not a valid PNG");
}
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);
if (!width || !height) throw new Error("icon.png has zero dimensions");

const ico = readFileSync(join(iconsDir, "icon.ico"));
if (ico.length < 6 || ico.readUInt16LE(0) !== 0 || ico.readUInt16LE(2) !== 1 || ico.readUInt16LE(4) < 1) {
  throw new Error("icon.ico is not a valid ICO");
}

console.log(`Tauri icons OK: icon.png ${width}x${height}, icon.ico ${ico.readUInt16LE(4)} image(s)`);
