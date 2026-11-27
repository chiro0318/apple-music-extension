// src/ 의 모듈들을 userscript 의 BEGIN/END 구간에 복사한다.
//   node scripts/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const userscriptPath = join(root, 'apple-music-lyrics-plus.user.js');
const MODULES = ['romaji-to-hangul.js', 'mecab-lite.js'];

let src = readFileSync(userscriptPath, 'utf8');
for (const name of MODULES) {
  const BEGIN = `  // ==== BEGIN ${name} ====`;
  const END = `  // ==== END ${name} ====`;
  const body = readFileSync(join(root, 'src', name), 'utf8')
    .split('\n')
    .filter((l) => !/module\.exports|eslint-disable/.test(l))
    .map((l) => (l ? '  ' + l : l))
    .join('\n')
    .trimEnd();
  const a = src.indexOf(BEGIN);
  const b = src.indexOf(END);
  if (a < 0 || b < 0 || b < a) throw new Error(`BEGIN/END markers not found for ${name}`);
  src = src.slice(0, a + BEGIN.length) + '\n' + body + '\n' + src.slice(b);
  console.log(`inlined ${name} (${body.length} chars)`);
}
writeFileSync(userscriptPath, src);
