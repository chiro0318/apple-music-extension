// 형태소 분석 로마자 생성기 회귀 테스트. 사전 조각(dict/unidic-lite-2.1.2/)이 있어야 한다.
//   node scripts/test-mecab-lite.mjs
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ML = require('../src/mecab-lite.js');

// dict/ 의 base64 조각을 이어 붙여 묶음(gzip)을 되살린다 (유저스크립트 로더와 같은 방식)
const dictDir = join(root, 'dict/unidic-lite-2.1.2');
const manifest = JSON.parse(readFileSync(join(dictDir, 'manifest.txt'), 'utf8'));
const gz = Buffer.concat(manifest.parts.map((p) => Buffer.from(readFileSync(join(dictDir, p.name), 'utf8'), 'base64')));
if (gz.length !== manifest.size) throw new Error('dictionary parts do not add up to manifest size');
const raw = gunzipSync(gz);
const tk = new ML.Tokenizer(ML.parseBundle(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)));

// [가사 조각(단어 span), 기대 로마자, 기대 띄어쓰기(조각 앞에서 단어가 시작하면 1)]
const cases = [
  [['沈む', 'よう', 'に', '溶けて', 'ゆく', 'よう', 'に'], ['shizumu', 'you', 'ni', 'tokete', 'yuku', 'you', 'ni'], '0101110'],
  // 한자 묶음 안에서 박을 나눌 때 ん 으로 시작하는 조각을 만들지 않는다
  [['自', '信', 'が'], ['ji', 'shin', 'ga'], '001'],
  // 다음 조각 맨 앞의 작은 ゃ 는 앞 글자와 한 음절
  [['出さ', 'なき', 'ゃ'], ['dasa', 'nakya', ''], '000'],
  // 조사 は/へ
  [['今日は東京へ行く'], ['kyou wa toukyou e iku'], '0'],
  // 조각을 넘는 촉음
  [['きっ', 'と'], ['kit', 'to'], '00'],
  [['ずっ', 'と', 'そばに', 'いたっ', 'て'], ['zut', 'to', 'soba ni', 'itat', 'te'], '00110'],
  // 모음 앞 ん
  [['今夜'], ["kon'ya"], '0'],
  // 장음 부호는 앞 모음을 겹쳐 쓴다
  [['メロディー'], ['merodii'], '0'],
  // 영어는 그대로
  [['You', ' ', 'are', ' ', 'my', ' ', 'love'], ['You', ' ', 'are', ' ', 'my', ' ', 'love'], '0010101'],
  [['Idol', ' ', '嘘は'], ['Idol', ' ', 'uso wa'], '001'],
];

let pass = 0;
for (const [parts, expected, breaks] of cases) {
  const r = ML.romanizeLine(tk, parts);
  const got = r.breaks.map(Number).join('');
  const ok = JSON.stringify(r.pieces) === JSON.stringify(expected) && got === breaks;
  pass += ok;
  if (!ok) {
    console.log(`FAIL ${parts.join('|')}`);
    console.log(`  got:      ${r.pieces.join('|')}  ${got}`);
    console.log(`  expected: ${expected.join('|')}  ${breaks}`);
  }
}
console.log(`${pass}/${cases.length} passed`);
process.exit(pass === cases.length ? 0 : 1);
