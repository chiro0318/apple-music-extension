// 일본어 형태소 분석기 (브라우저용) + 가사 로마자 발음 생성기
// userscript 에 그대로 복사해서 쓰고(scripts/build.mjs), Node 에서도 테스트할 수 있도록 순수 함수로 유지한다.
//
// 분석기는 MeCab 0.996 의 사전 조회·미등록어 처리·비터비 탐색을 그대로 옮긴 것이다 (kotoha 엔진 기반).
// 사전은 scripts/build-dict.mjs 로 만든 unidic-lite(UniDic 2.1.2) 묶음을 메모리에 올려 쓴다.
//
// 로마자는 Apple 의 ja-Latn 표기에 맞춘다: 헵번식, 장음은 쓰인 그대로(you, kyou), 조사 は/へ/を → wa/e/o,
// 촉음은 뒤 자음을 겹쳐 쓰고(katta, matchi), 모음 앞 ん 은 n' 로 쓴다.
// 결과는 romaji-to-hangul.js 가 그대로 한글로 바꿀 수 있는 형태다.

/* eslint-disable no-var */
var MecabLite = (() => {
  'use strict';

  const MAX_RESULTS = 512;
  const MAX_LOOKUP_BYTES = 65535;
  const MAX_GROUPING = 24; // MeCab 내장 기본값 (사전 dicrc 값이 아니라 이 값이 적용된다)

  // ---------------------------------------------------------------------------
  // 사전 묶음
  // ---------------------------------------------------------------------------
  /** scripts/build-dict.mjs 가 만든 묶음(압축을 푼 ArrayBuffer)을 읽는다. */
  function parseBundle(buffer) {
    const dv = new DataView(buffer);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== 'AMLD') throw new Error('not a mecab-lite dictionary');
    const count = dv.getUint32(4, true);
    const view = (i, T) => {
      if (i >= count) throw new Error('broken mecab-lite dictionary');
      const offset = dv.getUint32(8 + i * 8, true);
      const length = dv.getUint32(12 + i * 8, true);
      return new T(buffer, offset, length / T.BYTES_PER_ELEMENT);
    };
    const meta = JSON.parse(new TextDecoder().decode(view(0, Uint8Array)));
    if (meta.format !== 1) throw new Error('unsupported mecab-lite dictionary format');
    const lexicon = (i) => ({
      trie: view(i, Int32Array),
      lc: view(i + 1, Uint16Array),
      rc: view(i + 2, Uint16Array),
      wcost: view(i + 3, Int16Array),
      fid: view(i + 4, Uint32Array),
    });
    const matrix = view(16, Int16Array);
    // 행마다 차분으로 저장돼 있으므로 누적합으로 되돌린다 (Int16Array 가 16비트로 감싼다).
    for (let r = 0, cols = meta.matrixCols; r < meta.matrixRows; r++) {
      let acc = 0;
      for (let i = r * cols, end = i + cols; i < end; i++) matrix[i] = acc = acc + matrix[i];
    }
    return {
      meta,
      sys: lexicon(1),
      unk: lexicon(6),
      featOffsets: view(11, Uint32Array),
      featBytes: view(12, Uint8Array),
      chars: view(13, Uint32Array),
      rowMap: view(14, Uint16Array),
      colMap: view(15, Uint16Array),
      matrix,
    };
  }

  // Darts 공통 접두사 검색. 결과는 (값, 바이트 길이) 쌍.
  function prefixes(trie, text, from, to, out) {
    let b = trie[0];
    let count = 0;
    for (let i = from; ; i++) {
      const n = trie[b * 2];
      if (b === trie[b * 2 + 1] && n < 0 && count < MAX_RESULTS) {
        out[count * 2] = -n - 1;
        out[count * 2 + 1] = i - from;
        count++;
      }
      if (i === to) break;
      const p = b + text[i] + 1;
      if (b !== trie[p * 2 + 1]) break;
      b = trie[p * 2];
    }
    return count;
  }

  function exact(trie, key) {
    let b = trie[0];
    for (const byte of key) {
      const p = b + byte + 1;
      if (b !== trie[p * 2 + 1]) return -1;
      b = trie[p * 2];
    }
    const n = trie[b * 2];
    return b === trie[b * 2 + 1] && n < 0 ? -n - 1 : -1;
  }

  // ---------------------------------------------------------------------------
  // 분석기
  // ---------------------------------------------------------------------------
  const edge = () => ({
    lex: null, token: 0, lc: 0, rc: 0, wcost: 0, start: 0, length: 0, rlength: 0,
    cost: 0, prev: null, bnext: null, enext: null,
  });

  class Tokenizer {
    constructor(dict) {
      this.d = dict;
      this.cols = dict.meta.matrixCols;
      this.results = [];
      this.features = new Map();
      this.decoder = new TextDecoder();
      this.encoder = new TextEncoder();
      this.unkTokens = dict.meta.categories.map((name) => {
        const value = exact(dict.unk.trie, this.encoder.encode(name));
        if (value < 0) throw new Error('unsupported mecab-lite dictionary');
        return [value >> 8, value & 0xff];
      });
      this.space = dict.chars[0x20];
      this.mblen = 0;
      this.clen = 0;
      this.fail = 0;
    }

    cost(leftRc, rightLc) {
      const d = this.d;
      return d.matrix[d.rowMap[rightLc] * this.cols + d.colMap[leftRc]];
    }

    feature(lex, token) {
      const id = lex.fid[token];
      let f = this.features.get(id);
      if (!f) {
        const d = this.d;
        const [pos1, pos2, cform, pron, kana] = this.decoder
          .decode(d.featBytes.subarray(d.featOffsets[id], d.featOffsets[id + 1]))
          .split('\t');
        f = { pos1, pos2, cform, pron, kana };
        if (this.features.size > 50000) this.features.clear();
        this.features.set(id, f);
      }
      return f;
    }

    // utf8_to_ucs2 + CharProperty::getCharInfo. this.mblen 을 정한다.
    charInfo(text, p, end) {
      const left = end - p;
      const b = p < text.length ? text[p] : 0;
      let code = 0;
      if (b < 0x80) {
        this.mblen = 1;
        code = b;
      } else if (left >= 2 && (b & 0xe0) === 0xc0) {
        this.mblen = 2;
        code = ((b & 0x1f) << 6) | (text[p + 1] & 0x3f);
      } else if (left >= 3 && (b & 0xf0) === 0xe0) {
        this.mblen = 3;
        code = ((b & 0x0f) << 12) | ((text[p + 1] & 0x3f) << 6) | (text[p + 2] & 0x3f);
      } else if (left >= 4 && (b & 0xf8) === 0xf0) this.mblen = 4;
      else if (left >= 5 && (b & 0xfc) === 0xf8) this.mblen = 5;
      else if (left >= 6 && (b & 0xfe) === 0xfc) this.mblen = 6;
      else this.mblen = 1;
      return this.d.chars[code] || 0;
    }

    // CharProperty::seekToOtherType. this.fail, this.clen, this.mblen 을 정한다.
    seek(text, begin, end, info) {
      let p = begin;
      this.clen = 0;
      while (p !== end) {
        this.fail = this.charInfo(text, p, end);
        if (!(info & this.fail & 0x3ffff)) break;
        p += this.mblen;
        this.clen++;
        info = this.fail;
      }
      return p;
    }

    // Tokenizer::lookup. 후보들을 bnext 로 이은 목록을 돌려준다.
    lookup(text, begin, end) {
      if (end - begin >= MAX_LOOKUP_BYTES) end = begin + MAX_LOOKUP_BYTES;
      const begin2 = this.seek(text, begin, end, this.space);
      const info = this.fail;
      const type = (info >>> 18) & 0xff;
      let result = null;
      const add = (lex, token, length) => {
        result = {
          lex, token, lc: lex.lc[token], rc: lex.rc[token], wcost: lex.wcost[token],
          start: begin2, length, rlength: begin2 - begin + length,
          cost: 0, prev: null, bnext: result, enext: null,
        };
      };
      const { sys, unk } = this.d;
      const count = prefixes(sys.trie, text, begin2, end, this.results);
      for (let i = 0; i < count; i++) {
        const value = this.results[i * 2];
        for (let j = 0; j < (value & 0xff); j++) add(sys, (value >> 8) + j, this.results[i * 2 + 1]);
      }
      if (result && !(info >>> 31)) return result;

      let begin3 = begin2 + this.mblen;
      let groupBegin3 = -1;
      const addUnknown = () => {
        const [first, size] = this.unkTokens[type];
        for (let k = 0; k < size; k++) add(unk, first + k, begin3 - begin2);
      };
      if (begin3 > end) {
        addUnknown();
        if (result) return result;
      }
      if ((info >>> 30) & 1) {
        const single = begin3;
        begin3 = this.seek(text, begin3, end, info);
        if (this.clen <= MAX_GROUPING) addUnknown();
        groupBegin3 = begin3;
        begin3 = single;
      }
      for (let i = 1; i <= ((info >>> 26) & 0xf); i++) {
        if (begin3 > end) break;
        if (begin3 === groupBegin3) continue;
        addUnknown();
        if (!(info & this.charInfo(text, begin3, end) & 0x3ffff)) break;
        begin3 += this.mblen;
      }
      if (!result) addUnknown();
      return result;
    }

    // Viterbi::connect. 비용이 같으면 먼저 나온 후보를 남긴다 (MeCab 의 `<` 와 같음).
    connect(pos, first, ends) {
      for (let right = first; right; right = right.bnext) {
        let best = null;
        let bestCost = 2147483647;
        for (let left = ends[pos] || null; left; left = left.enext) {
          const cost = left.cost + this.cost(left.rc, right.lc) + right.wcost;
          if (cost < bestCost) {
            best = left;
            bestCost = cost;
          }
        }
        if (!best) throw new Error('MeCab analysis failed');
        right.prev = best;
        right.cost = bestCost;
        const end = pos + right.rlength;
        right.enext = ends[end] || null;
        ends[end] = right;
      }
    }

    /**
     * 문자열을 형태소로 나눈다.
     * 반환: [{ surface, start, end, pos1, pos2, cform, pron, kana }] — start/end 는 input 의 문자(UTF-16) 위치
     */
    tokenize(input) {
      const text = this.encoder.encode(input);
      const length = text.length;
      // UTF-8 바이트 위치 → UTF-16 위치
      const charAt = new Uint32Array(length + 1);
      for (let i = 0, b = 0; i < input.length; i++) {
        const c = input.codePointAt(i);
        const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
        for (let k = 0; k < n; k++) charAt[b + k] = i;
        b += n;
        if (c >= 0x10000) i++;
      }
      charAt[length] = input.length;

      const ends = [edge()];
      for (let pos = 0; pos < length; pos++) if (ends[pos]) this.connect(pos, this.lookup(text, pos, length), ends);
      const eos = edge();
      for (let pos = length; pos >= 0; pos--) {
        if (ends[pos]) {
          this.connect(pos, eos, ends);
          break;
        }
      }
      const tokens = [];
      for (let node = eos.prev; node && node.lex; node = node.prev) {
        const start = charAt[node.start];
        const end = charAt[node.start + node.length];
        tokens.push({ surface: input.slice(start, end), start, end, ...this.feature(node.lex, node.token) });
      }
      return tokens.reverse();
    }
  }

  // ---------------------------------------------------------------------------
  // 가나 → 로마자
  // ---------------------------------------------------------------------------
  const KANA_RE = /^[ぁ-ゖァ-ヺーゝゞヽヾ]+$/;
  const HAS_KANA_OR_KANJI = /[ぁ-ゖァ-ヺ㐀-鿿豈-﫿々]/;
  const isKana = (s) => KANA_RE.test(s);
  /** 가타카나 → 히라가나 (ー 는 그대로) */
  const toHiragana = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

  const MONO = {};
  {
    const rows = {
      '': 'あいうえお', k: 'かきくけこ', g: 'がぎぐげご', s: 'さしすせそ', z: 'ざじずぜぞ', t: 'たちつてと',
      d: 'だぢづでど', n: 'なにぬねの', h: 'はひふへほ', b: 'ばびぶべぼ', p: 'ぱぴぷぺぽ', m: 'まみむめも',
      r: 'らりるれろ', y: 'や\0ゆ\0よ', w: 'わゐ\0ゑを',
    };
    for (const [c, kana] of Object.entries(rows)) {
      [...kana].forEach((k, i) => {
        if (k !== '\0') MONO[k] = c + 'aiueo'[i];
      });
    }
    Object.assign(MONO, {
      し: 'shi', ち: 'chi', つ: 'tsu', ふ: 'fu', じ: 'ji', ぢ: 'ji', づ: 'zu', ゐ: 'i', ゑ: 'e', を: 'o',
      ゔ: 'bu', ん: 'n', ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ゎ: 'wa',
      ゕ: 'ka', ゖ: 'ke',
    });
  }
  // 앞 글자 + 작은 글자
  const DIGRAPH = {};
  {
    const yoon = { き: 'ky', ぎ: 'gy', に: 'ny', ひ: 'hy', び: 'by', ぴ: 'py', み: 'my', り: 'ry' };
    for (const [k, c] of Object.entries(yoon)) Object.assign(DIGRAPH, { [k + 'ゃ']: c + 'a', [k + 'ゅ']: c + 'u', [k + 'ょ']: c + 'o', [k + 'ぇ']: c + 'e' });
    for (const [k, c] of Object.entries({ し: 'sh', ち: 'ch', じ: 'j', ぢ: 'j' })) {
      Object.assign(DIGRAPH, { [k + 'ゃ']: c + 'a', [k + 'ゅ']: c + 'u', [k + 'ょ']: c + 'o', [k + 'ぇ']: c + 'e' });
    }
    Object.assign(DIGRAPH, {
      てぃ: 'ti', でぃ: 'di', とぅ: 'tu', どぅ: 'du', てゅ: 'tyu', でゅ: 'dyu',
      ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo', ふゅ: 'fu',
      うぃ: 'wi', うぇ: 'we', うぉ: 'wo', いぇ: 'ye',
      つぁ: 'tsa', つぃ: 'tsi', つぇ: 'tse', つぉ: 'tso',
      すぃ: 'si', ずぃ: 'zi', くぁ: 'ka', ぐぁ: 'ga',
      ゔぁ: 'ba', ゔぃ: 'bi', ゔぇ: 'be', ゔぉ: 'bo', ゔゅ: 'byu',
    });
  }
  const SMALL = new Set([...'ぁぃぅぇぉゃゅょゎ']);
  const SPECIAL_MORA = new Set([...'んっー']);
  const VOWEL_RE = /[aiueo]$/;

  /**
   * 히라가나가 섞인 조각들을 이어서 로마자로 바꾼다. 조각 경계를 넘는 촉음·ん 도 앞뒤를 보고 처리한다.
   * 가나가 아닌 글자(영어, 숫자, 기호, 읽지 못한 한자)는 그대로 둔다.
   */
  function romanizePieces(pieces) {
    // 조각 경계를 지우지 않도록 글자 단위로 펼친다.
    const chars = [];
    pieces.forEach((p, pi) => {
      for (const ch of p) chars.push({ ch, pi });
    });
    const out = pieces.map(() => '');
    // i 이후(공백 건너뜀) 처음 나오는 가나 음절의 로마자
    const syllableAt = (i) => {
      while (i < chars.length && /\s/.test(chars[i].ch)) i++;
      if (i >= chars.length) return '';
      const two = chars[i].ch + (chars[i + 1] ? chars[i + 1].ch : '');
      return DIGRAPH[two] || MONO[chars[i].ch] || '';
    };
    for (let i = 0; i < chars.length; i++) {
      const { ch, pi } = chars[i];
      if (ch === 'っ') {
        const next = syllableAt(i + 1);
        if (next && !/^[aiueon]/.test(next)) out[pi] += next.startsWith('ch') ? 't' : next[0];
        continue;
      }
      if (ch === 'ー') {
        const m = (out[pi] || (pi > 0 ? out[pi - 1] : '')).match(VOWEL_RE);
        if (m) out[pi] += m[0];
        continue;
      }
      if (ch === 'ゝ' || ch === 'ゞ') continue;
      // 작은 글자가 다음 조각 맨 앞에 떨어져 있어도 한 음절로 읽는다 (なき|ゃ → nakya|).
      const next1 = chars[i + 1];
      let rom = next1 && SMALL.has(next1.ch) ? DIGRAPH[ch + next1.ch] : undefined;
      if (rom) i++;
      else rom = MONO[ch];
      if (rom === undefined) {
        out[pi] += ch;
        continue;
      }
      if (rom === 'n') {
        const next = syllableAt(i + 1);
        if (next && /^[aiueoy]/.test(next) && chars[i + 1] && !/\s/.test(chars[i + 1].ch)) rom = "n'";
      }
      out[pi] += rom;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 가사 한 줄 → 단어 span 별 로마자
  // ---------------------------------------------------------------------------
  // 앞에 띄어 쓰는 품사 (자립어). 조사 중 격·계·부·종조사도 Apple 로마자처럼 띄운다 (kimi no, subete o).
  const WORD_POS = new Set(['名詞', '代名詞', '形状詞', '連体詞', '副詞', '接続詞', '感動詞', '動詞', '形容詞', '接頭辞']);
  const SPACED_PARTICLES = new Set(['格助詞', '係助詞', '副助詞', '終助詞']);
  const PARTICLE_READING = { は: 'わ', へ: 'え', を: 'を' };

  /** 형태소 하나의 읽기 (히라가나). 읽을 수 없으면 null. */
  function readingOf(t) {
    if (t.pos1 === '助詞' && PARTICLE_READING[t.surface]) return PARTICLE_READING[t.surface];
    if (t.kana) return toHiragana(t.kana);
    if (isKana(t.surface)) return toHiragana(t.surface);
    return null;
  }

  // 히라가나를 박(拍) 단위로 나눈다 (작은 ゃゅょ 등은 앞 글자에 붙음).
  function morae(s) {
    const out = [];
    for (const ch of s) {
      if (SMALL.has(ch) && out.length) out[out.length - 1] += ch;
      else out.push(ch);
    }
    return out;
  }

  /**
   * 형태소의 읽기를 표기 글자마다 나눠 준다 (송이가나 맞추기).
   * 가나는 제 글자로, 한자 묶음은 남은 읽기로 맞추고, 한자 묶음 안에서는 박 수를 글자 수로 고르게 나눈다.
   * 반환: 표기와 길이가 같은 배열 (UTF-16 단위, 서로게이트 뒤쪽은 '')
   */
  function alignReading(surface, reading) {
    const n = surface.length;
    const per = new Array(n).fill('');
    if (!n) return per;
    const hira = toHiragana(surface);
    if (hira === reading) {
      for (let i = 0; i < n; i++) per[i] = hira[i];
      return per;
    }
    // 가나 / 가나 아닌 글자 묶음으로 나눈다
    const runs = [];
    for (let i = 0; i < n; ) {
      const kana = isKana(surface[i]);
      let j = i + 1;
      while (j < n && isKana(surface[j]) === kana) j++;
      runs.push({ start: i, end: j, kana });
      i = j;
    }
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = runs.map((r) => (r.kana ? `(${esc(hira.slice(r.start, r.end))})` : '(.+?)')).join('');
    const m = runs.length > 1 || !runs[0].kana ? new RegExp(`^${pattern}$`).exec(reading) : null;
    if (!m) {
      per[0] = reading;
      return per;
    }
    runs.forEach((r, k) => {
      const part = m[k + 1];
      const len = r.end - r.start;
      if (r.kana || len === 1) {
        if (r.kana && part.length === len) for (let i = 0; i < len; i++) per[r.start + i] = part[i];
        else per[r.start] = part;
        return;
      }
      // 경계는 고르게 나눈 자리에서 반올림하되, ん・っ・ー 로 시작하는 조각은 만들지 않는다 (自信 → じ|しん).
      const mo = morae(part);
      const cuts = [0];
      for (let i = 1; i < len; i++) {
        const x = (i * mo.length) / len;
        const ok = (c) => c > cuts[cuts.length - 1] && c < mo.length && !SPECIAL_MORA.has(mo[c]);
        const near = Math.round(x);
        const other = near > x ? Math.floor(x) : Math.ceil(x);
        cuts.push(ok(near) ? near : ok(other) ? other : Math.max(near, cuts[cuts.length - 1]));
      }
      cuts.push(mo.length);
      for (let i = 0; i < len; i++) per[r.start + i] = mo.slice(cuts[i], cuts[i + 1]).join('');
    });
    return per;
  }

  /**
   * 가사 한 줄의 조각들(단어 span 텍스트와 그 사이 공백)을 받아 조각마다 로마자를 돌려준다.
   * parts: 문자열 배열. 이어 붙이면 줄 전체가 된다.
   * 반환: {
   *   pieces: 로마자 배열(길이 같음, 공백 조각은 그대로),
   *   breaks: 조각마다 앞에서 단어가 새로 시작하는지 (조각 사이를 띄울지),
   *   readable: 일본어를 하나라도 읽었는지
   * }
   */
  function romanizeLine(tokenizer, parts) {
    const line = parts.join('');
    const n = line.length;
    const per = new Array(n).fill(null); // 글자마다 읽기 (null = 원문 글자 그대로)
    const spaceBefore = new Array(n).fill(false);
    let readable = false;
    let prev = null;
    for (const t of tokenizer.tokenize(line)) {
      const reading = readingOf(t);
      if (reading !== null) {
        readable = readable || HAS_KANA_OR_KANJI.test(t.surface);
        alignReading(t.surface, reading).forEach((r, i) => (per[t.start + i] = r));
      }
      const word =
        WORD_POS.has(t.pos1) ||
        (t.pos1 === '助詞' && SPACED_PARTICLES.has(t.pos2)) ||
        reading === null ||
        (prev && prev.reading === null);
      if (prev && word && !(prev.pos1 === '接頭辞')) spaceBefore[t.start] = true;
      prev = { ...t, reading };
    }
    const hira = [];
    const breaks = [];
    let offset = 0;
    for (const part of parts) {
      breaks.push(offset > 0 && (spaceBefore[offset] || /\s/.test(line[offset - 1])));
      let s = '';
      for (let i = offset; i < offset + part.length; i++) {
        if (/\s/.test(line[i])) {
          s += ' ';
          continue;
        }
        if (spaceBefore[i] && i > offset && !/\s$/.test(s)) s += ' ';
        s += per[i] === null ? line[i] : per[i];
      }
      hira.push(s.replace(/\s+/g, ' '));
      offset += part.length;
    }
    const pieces = romanizePieces(hira).map((p, i) => (/^\s+$/.test(parts[i]) ? parts[i] : p.trim()));
    return { pieces, breaks, readable };
  }

  return { parseBundle, Tokenizer, romanizePieces, romanizeLine, alignReading, toHiragana };
})();

if (typeof module !== 'undefined') module.exports = MecabLite;
