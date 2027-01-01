import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);

const FONT_FACES: Array<{ file: string; family: string; weight: number }> = [
  { file: "fonts/Inter-Regular.woff2", family: "Inter", weight: 400 },
  { file: "fonts/Inter-Medium.woff2", family: "Inter", weight: 500 },
  { file: "fonts/Inter-SemiBold.woff2", family: "Inter", weight: 600 },
  { file: "fonts/JetBrainsMono-Regular.woff2", family: "JetBrains Mono", weight: 400 },
  { file: "fonts/JetBrainsMono-Medium.woff2", family: "JetBrains Mono", weight: 500 },
];

let cachedCss: string | undefined;
let cachedJs: string | undefined;
let cachedFontCss: string | undefined;
let cachedElkGzipBase64: string | undefined;

export function explorerCss(): string {
  cachedCss ??= readAsset("explorer.css").toString("utf8");
  return cachedCss;
}

export function explorerJs(): string {
  cachedJs ??= readAsset("explorer.js").toString("utf8");
  return cachedJs;
}

export function explorerFontCss(): string {
  if (cachedFontCss) {
    return cachedFontCss;
  }
  const faces = FONT_FACES.map((face) => {
    const base64 = readAsset(face.file).toString("base64");
    return `@font-face{font-family:"${face.family}";src:url("data:font/woff2;base64,${base64}") format("woff2");font-weight:${face.weight};font-style:normal;font-display:swap;}`;
  });
  cachedFontCss = faces.join("");
  return cachedFontCss;
}

/** Gzipped elkjs, base64-encoded, for offline embedding without a CDN. */
export function elkGzipBase64(): string {
  if (cachedElkGzipBase64) {
    return cachedElkGzipBase64;
  }
  const elkPath = require.resolve("elkjs/lib/elk.bundled.js");
  const source = readFileSync(elkPath);
  cachedElkGzipBase64 = gzipSync(source, { level: 9 }).toString("base64");
  return cachedElkGzipBase64;
}

function readAsset(relativePath: string): Buffer {
  const file = resolveAsset(relativePath);
  return readFileSync(file);
}

function resolveAsset(relativePath: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "assets", relativePath),
    path.join(here, "..", "..", "src", "export", "assets", relativePath),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Missing explorer asset ${relativePath}. Run npm run build so dist/export/assets is populated.`);
}
