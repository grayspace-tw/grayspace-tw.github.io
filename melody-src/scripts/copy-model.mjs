import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules/@spotify/basic-pitch/model');
const dest = path.join(root, 'public/model');

if (!existsSync(src)) {
  console.error('找不到 @spotify/basic-pitch 模型。請先在 melody-src 執行 npm install。');
  process.exit(1);
}

mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
console.log('已複製 Basic Pitch 模型到', dest);
