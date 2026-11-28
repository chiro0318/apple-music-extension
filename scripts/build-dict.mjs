// unidic-lite(UniDic 2.1.2) 의 MeCab 컴파일 사전을 브라우저용 묶음 하나로 만든다.
//   node scripts/build-dict.mjs <unidic-lite dicdir> [출력 경로]
//
// 분석에 쓰는 데이터(트라이, 토큰의 연접 ID·비용, 문자 정의, 연접 비용표)는 그대로 두고
// 결과 표시에 필요한 자질(품사 1·2, 활용형, 발음형, 가나형)만 남긴다. 분석 결과는 원본 사전과 같다.
// 연접 비용표는 똑같은 행·열을 하나로 합치고, 행마다 앞 값과의 차이로 바꿔 gzip 이 잘 줄이게 한다.
// 형식은 src/mecab-lite.js 의 parseBundle 과 맞춘다.
//
// 배포 형태: gzip 한 묶음을 base64 텍스트 조각(약 4MB)으로 나누고 manifest.txt(JSON) 에 크기와 체크섬을 적는다.
// 확장자를 .txt 로 두는 건 매니저가 JSON 응답을 따로 처리하다 멈추는 경우(Stay)를 피하려는 것이다.
// 유저스크립트 매니저마다 바이너리 응답(arraybuffer) 지원이 제각각이라(Stay 구버전은 빈 객체를 돌려준다)
// 어디서나 되는 짧은 ASCII 텍스트로 받는다.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [dicdir, outArg] = process.argv.slice(2);
if (!dicdir) {
  console.error('usage: node scripts/build-dict.mjs <unidic-lite dicdir> [out dir]');
  process.exit(1);
}
const DICT_FILE = 'unidic-lite-2.1.2.amld.gz'; // 유저스크립트의 DICT_FILE (브라우저 캐시 키) 과 같아야 한다
const outDir = outArg || join(root, 'dict/unidic-lite-2.1.2');
const PART_BYTES = 3 * 1024 * 1024; // 3의 배수 → 조각마다 base64 를 따로 풀 수 있다 (약 4MB 텍스트)

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const MAGIC = 0xef718f77;
const HEADER = 72;
// UniDic 2.1.2 자질 순서: pos1..4, cType, cForm, lForm, lemma, orth, pron, orthBase, pronBase,
// goshu, iType, iForm, fType, fForm, kana, ...
const FIELDS = { pos1: 0, pos2: 1, cform: 5, pron: 9, kana: 17 };

// 쉼표로 나누되, 큰따옴표로 감싼 칸은 CSV 규칙을 따른다 (MeCab/fugashi 와 같음).
function splitFeature(feature) {
  if (!feature.includes('"')) return feature.split(',');
  const fields = [];
  let i = 0;
  for (;;) {
    let field = '';
    if (feature[i] === '"') {
      for (i++; i < feature.length; i++) {
        if (feature[i] !== '"') field += feature[i];
        else if (feature[i + 1] === '"') field += feature[i++];
        else break;
      }
      i++;
    }
    const comma = feature.indexOf(',', i);
    field += feature.slice(i, comma < 0 ? undefined : comma);
    fields.push(field);
    if (comma < 0) return fields;
    i = comma + 1;
  }
}

const features = new Map(); // 줄인 자질 문자열 → id (sys/unk 공용)
function featureId(raw) {
  const f = splitFeature(raw);
  const at = (i) => (f.length > i && f[i] !== '*' ? f[i] : '');
  const key = [at(FIELDS.pos1), at(FIELDS.pos2), at(FIELDS.cform), at(FIELDS.pron), at(FIELDS.kana)].join('\t');
  let id = features.get(key);
  if (id === undefined) features.set(key, (id = features.size));
  return id;
}

function readLexicon(path) {
  const buf = readFileSync(path);
  const v = (i) => buf.readUInt32LE(i * 4);
  const [version, dsize, tsize, fsize] = [v(1), v(6), v(7), v(8)];
  if ((v(0) ^ MAGIC) >>> 0 !== HEADER + dsize + tsize + fsize || version !== 102)
    throw new Error(`unsupported MeCab dictionary: ${path}`);
  const charset = buf.toString('latin1', 40, 72);
  if (!/^utf-?8\0/i.test(charset)) throw new Error(`dictionary must be UTF-8: ${path}`);
  const trie = buf.subarray(HEADER, HEADER + dsize);
  const tokens = buf.subarray(HEADER + dsize, HEADER + dsize + tsize);
  const feat = buf.subarray(HEADER + dsize + tsize, HEADER + dsize + tsize + fsize);
  const n = tsize / 16;
  const lc = new Uint16Array(n);
  const rc = new Uint16Array(n);
  const wcost = new Int16Array(n);
  const fid = new Uint32Array(n);
  const cache = new Map(); // 자질 오프셋 → id
  for (let t = 0; t < n; t++) {
    const o = t * 16;
    lc[t] = tokens.readUInt16LE(o);
    rc[t] = tokens.readUInt16LE(o + 2);
    wcost[t] = tokens.readInt16LE(o + 6);
    const off = tokens.readUInt32LE(o + 8);
    let id = cache.get(off);
    if (id === undefined) {
      id = featureId(feat.toString('utf8', off, feat.indexOf(0, off)));
      cache.set(off, id);
    }
    fid[t] = id;
  }
  return { trie: new Uint8Array(trie), lc, rc, wcost, fid };
}

const sys = readLexicon(join(dicdir, 'sys.dic'));
const unk = readLexicon(join(dicdir, 'unk.dic'));

// char.bin: 범주 수, 범주 이름(32바이트씩), 문자 0..0xfffe 의 범주 정보(u32)
const chars = readFileSync(join(dicdir, 'char.bin'));
const catCount = chars.readUInt32LE(0);
const categories = Array.from({ length: catCount }, (_, i) => {
  const name = chars.subarray(4 + i * 32, 36 + i * 32);
  return name.toString('utf8', 0, name.indexOf(0));
});
const charStart = 4 + catCount * 32;
const charTable = new Uint8Array(chars.subarray(charStart, charStart + 0xffff * 4));

// matrix.bin: lsize, rsize (u16), 비용 i16[left + lsize * right]
const mbuf = readFileSync(join(dicdir, 'matrix.bin'));
const lsize = mbuf.readUInt16LE(0);
const rsize = mbuf.readUInt16LE(2);
const cost = new Int16Array(mbuf.buffer.slice(mbuf.byteOffset + 4, mbuf.byteOffset + 4 + lsize * rsize * 2));
const rowKey = (r) => Buffer.from(cost.buffer, r * lsize * 2, lsize * 2).toString('latin1');
const rowMap = new Uint16Array(rsize);
const rows = [];
{
  const seen = new Map();
  for (let r = 0; r < rsize; r++) {
    const k = rowKey(r);
    let id = seen.get(k);
    if (id === undefined) {
      seen.set(k, (id = rows.length));
      rows.push(r);
    }
    rowMap[r] = id;
  }
}
const colMap = new Uint16Array(lsize);
const cols = [];
{
  const seen = new Map();
  for (let l = 0; l < lsize; l++) {
    let k = '';
    for (const r of rows) k += String.fromCharCode(cost[l + lsize * r] & 0xffff);
    let id = seen.get(k);
    if (id === undefined) {
      seen.set(k, (id = cols.length));
      cols.push(l);
    }
    colMap[l] = id;
  }
}
// 줄인 비용표를 행마다 차분으로 저장한다 (불러올 때 누적합으로 되돌림).
const reduced = new Int16Array(rows.length * cols.length);
rows.forEach((r, ri) => {
  let prev = 0;
  cols.forEach((l, ci) => {
    const v = cost[l + lsize * r];
    reduced[ri * cols.length + ci] = (v - prev) << 16 >> 16;
    prev = v;
  });
});

const featBytes = [];
const featOffsets = new Uint32Array(features.size + 1);
{
  let off = 0;
  let i = 0;
  for (const key of features.keys()) {
    const b = Buffer.from(key, 'utf8');
    featBytes.push(b);
    featOffsets[i++] = off;
    off += b.length;
  }
  featOffsets[i] = off;
}

const meta = {
  format: 1,
  name: 'unidic-lite',
  version: readFileSync(join(dicdir, 'version'), 'utf8').trim(),
  categories,
  lsize,
  rsize,
  matrixRows: rows.length,
  matrixCols: cols.length,
};

// 묶음: 'AMLD' u32, 구역 수 u32, (오프셋 u32, 길이 u32) * 구역 수, 구역들(4바이트 정렬)
const sections = [
  Buffer.from(JSON.stringify(meta), 'utf8'),
  sys.trie, sys.lc, sys.rc, sys.wcost, sys.fid,
  unk.trie, unk.lc, unk.rc, unk.wcost, unk.fid,
  featOffsets, Buffer.concat(featBytes),
  charTable, rowMap, colMap, reduced,
].map((s) => Buffer.from(s.buffer, s.byteOffset, s.byteLength));
const headSize = 8 + sections.length * 8;
const align = (n) => (n + 3) & ~3;
let offset = align(headSize);
const table = [];
for (const s of sections) {
  table.push([offset, s.length]);
  offset = align(offset + s.length);
}
const bundle = Buffer.alloc(offset);
bundle.write('AMLD', 0, 'latin1');
bundle.writeUInt32LE(sections.length, 4);
table.forEach(([o, n], i) => {
  bundle.writeUInt32LE(o, 8 + i * 8);
  bundle.writeUInt32LE(n, 12 + i * 8);
  sections[i].copy(bundle, o);
});

const gz = gzipSync(bundle, { level: 9 });
mkdirSync(outDir, { recursive: true });
const parts = [];
for (let i = 0, off = 0; off < gz.length; i++, off += PART_BYTES) {
  const chunk = gz.subarray(off, off + PART_BYTES);
  const name = `part-${String(i).padStart(2, '0')}.txt`;
  writeFileSync(join(outDir, name), chunk.toString('base64'));
  parts.push({ name, size: chunk.length });
}
const manifest = { format: 1, file: DICT_FILE, size: gz.length, adler32: adler32(gz), parts };
writeFileSync(join(outDir, 'manifest.txt'), JSON.stringify(manifest, null, 1) + '\n');
console.log(
  `features ${features.size}, matrix ${rsize}x${lsize} -> ${rows.length}x${cols.length}\n` +
    `bundle ${(bundle.length / 1e6).toFixed(1)}MB, gzip ${(gz.length / 1e6).toFixed(1)}MB -> ${outDir} (${parts.length} base64 parts)`,
);
