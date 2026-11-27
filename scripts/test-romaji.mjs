// 로마자 → 한글 변환기 회귀 테스트. 기대값은 Apple 의 자동 생성 한글 발음(ja-Hang)에서 가져왔다.
//   node scripts/test-romaji.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../src/romaji-to-hangul.js');

// [로마자 span 들, Apple 한글 span 들, 원문(영어 단어 유지 판단용)]
const cases = [
  [['muteki no', 'egao', 'de', 'arasu', 'medi', 'a'], ['무테키노', '에가오', '데', '아라스', '메디', '아']],
  [['shiritai', 'sono', 'himitsu', 'misu', 'teri', 'asu'], ['시리타이', '소노', '히미츠', '미스', '테리', '아스']],
  [['nuketeru', 'toko sae', 'kanojo no', 'eri', 'a'], ['누케테루', '토코사에', '카노죠노', '에리', '아']],
  [['yume', 'nara', 'ba', 'dore', 'hodo', 'yo', 'katta', 'de', 'shou'], ['유메', '나라', '바', '도레', '호도', '요', '캇따', '데', '쇼우']],
  [['kit', 'to', 'kit', 'to'], ['킷', '또', '킷', '또']],
  [['u', 'tto'], ['웃', '또']],
  [['zen', 'bu', 'zen', 'bu'], ['젬', '부', '젬', '부']],
  [['nante'], ['난떼']],
  [['nanka'], ['난까']],
  [['ku', 'n'], ['쿤', '']],
  [['jibun o', 'yurusenai'], ['지분오', '유루세나이']],
  [['doko ni iku'], ['도코니 이쿠']],
  [['toko sae', 'kanojo no'], ['토코사에', '카노죠노']],
  [['suki na taipu'], ['스키나 타이푸']],
  [['Idol', 'uso wa'], ['Idol', '우소와'], 'Idol 嘘は'],
  [['You', 'are', 'my', 'love'], ['You', 'are', 'my', 'love'], 'You are my love'],
];

let pass = 0;
for (const [latn, expected, original] of cases) {
  const got = R.convertPieces(latn, { koreanSpacing: true, keepWords: R.latinWordsOf(original || '') });
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  pass += ok;
  if (!ok) console.log(`FAIL ${latn.join('|')}\n  got:      ${got.join('|')}\n  expected: ${expected.join('|')}`);
}
console.log(`${pass}/${cases.length} passed`);
process.exit(pass === cases.length ? 0 : 1);
