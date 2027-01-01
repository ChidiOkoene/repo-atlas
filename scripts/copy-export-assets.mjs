import { cpSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const from = path.join(root, "src", "export", "assets");
const to = path.join(root, "dist", "export", "assets");
mkdirSync(path.dirname(to), { recursive: true });
cpSync(from, to, { recursive: true });
