// src/romaji-to-hangul.js 를 userscript 의 BEGIN/END 구간에 복사한다.
//   node scripts/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const userscriptPath = join(root, 'apple-music-lyrics-plus.user.js');
const converterPath = join(root, 'src/romaji-to-hangul.js');

const BEGIN = '  // ==== BEGIN romaji-to-hangul.js ====';
const END = '  // ==== END romaji-to-hangul.js ====';

const converter = readFileSync(converterPath, 'utf8')
  .split('\n')
  .filter((l) => !/module\.exports|eslint-disable/.test(l))
  .map((l) => (l ? '  ' + l : l))
  .join('\n')
  .trimEnd();

const src = readFileSync(userscriptPath, 'utf8');
const a = src.indexOf(BEGIN);
const b = src.indexOf(END);
if (a < 0 || b < 0 || b < a) throw new Error('BEGIN/END markers not found');

const out = src.slice(0, a + BEGIN.length) + '\n' + converter + '\n' + src.slice(b);
writeFileSync(userscriptPath, out);
console.log(`inlined ${converter.length} chars into ${userscriptPath}`);
