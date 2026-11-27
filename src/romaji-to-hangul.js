// 일본어 로마자(헵번식, Apple 의 ja-Latn 발음) → 한글 발음 변환기
// userscript 에 그대로 복사해서 쓰고, 단독으로도 테스트할 수 있도록 순수 함수로 유지한다.
//
// 규칙 (Apple 이 자동 생성하는 ja-Hang 표기를 기준으로 맞춤)
//  - k → ㅋ, t → ㅌ, p → ㅍ (어두에서도 거센소리: kimi → 키미)
//  - tsu → 츠, su → 스, zu → 즈, shi → 시, chi → 치, ji → 지
//  - 요음: kyo → 쿄, sho → 쇼, jo → 죠, cha → 챠
//  - ん: m/b/p 앞 ㅁ, 그 외 ㄴ 받침. 뒤의 k/t/p/ch 는 된소리 (zenbu → 젬부, nante → 난떼, nanka → 난까)
//  - 촉음(겹자음): 앞 글자에 ㅅ 받침(p 앞은 ㅂ) + 뒤 자음 된소리 (katta → 캇따, ippai → 입빠이),
//    단어 경계를 넘어도 적용 (kit|to → 킷|또, u|tto → 웃|또)
//  - 장음은 쓰인 그대로 (shou → 쇼우), 장음 부호(ō 등)는 모음을 겹쳐 씀
//  - 원문에 그대로 있는 라틴 단어(영어 가사)는 바꾸지 않음
//  - 띄어쓰기: 로마자는 조사를 띄우지만(egao de, kimi wa) 한글은 앞 단어에 붙인다 (에가오데, 키미와)

/* eslint-disable no-var */
var RomajiToHangul = (() => {
  'use strict';

  // 초성 / 중성 / 종성 인덱스
  const L = {
    g: 0, kk: 1, n: 2, d: 3, tt: 4, r: 5, m: 6, b: 7, pp: 8,
    s: 9, ss: 10, x: 11, j: 12, jj: 13, ch: 14, k: 15, t: 16, p: 17, h: 18,
  };
  const V = {
    a: 0, ya: 2, e: 5, ye: 7, o: 8, wa: 9, we: 15, wi: 16, yo: 12, u: 13, yu: 17, eu: 18, i: 20,
  };
  const T = { none: 0, n: 4, m: 16, b: 17, s: 19, ng: 21 };

  const compose = (l, v, t = 0) => String.fromCharCode(0xac00 + (l * 21 + v) * 28 + t);
  const decompose = (ch) => {
    if (!ch) return null;
    const c = ch.charCodeAt(0) - 0xac00;
    if (c < 0 || c > 11171) return null;
    return { l: Math.floor(c / 588), v: Math.floor((c % 588) / 28), t: c % 28 };
  };

  // 음절 표: 로마자 → [초성, 중성]
  // l / v 는 일부러 넣지 않는다: 영어 단어(love, live...)를 로마자로 오인하지 않도록.
  const SYL = {};
  const add = (rom, l, v) => (SYL[rom] = [L[l], V[v]]);

  add('a', 'x', 'a'); add('i', 'x', 'i'); add('u', 'x', 'u'); add('e', 'x', 'e'); add('o', 'x', 'o');
  const basic = { k: 'k', g: 'g', t: 't', d: 'd', n: 'n', h: 'h', b: 'b', p: 'p', m: 'm', r: 'r' };
  for (const [c, l] of Object.entries(basic)) {
    for (const v of ['a', 'i', 'u', 'e', 'o']) add(c + v, l, v);
  }
  for (const v of ['a', 'e', 'o']) { add('s' + v, 's', v); add('z' + v, 'j', v); }
  add('su', 's', 'eu'); add('zu', 'j', 'eu'); add('si', 's', 'i'); add('zi', 'j', 'i');
  add('du', 'j', 'eu'); // づ
  add('shi', 's', 'i'); add('sha', 's', 'ya'); add('shu', 's', 'yu'); add('sho', 's', 'yo'); add('she', 's', 'ye');
  add('chi', 'ch', 'i'); add('cha', 'ch', 'ya'); add('chu', 'ch', 'yu'); add('cho', 'ch', 'yo'); add('che', 'ch', 'e');
  add('tsu', 'ch', 'eu'); add('tsa', 'ch', 'a'); add('tsi', 'ch', 'i'); add('tse', 'ch', 'e'); add('tso', 'ch', 'o');
  add('ji', 'j', 'i'); add('ja', 'j', 'ya'); add('ju', 'j', 'yu'); add('jo', 'j', 'yo'); add('je', 'j', 'e');
  add('fu', 'h', 'u'); add('fa', 'h', 'wa'); add('fi', 'h', 'wi'); add('fe', 'h', 'we'); add('fo', 'h', 'o');
  add('hu', 'h', 'u');
  add('ti', 't', 'i'); add('tu', 't', 'u'); add('di', 'd', 'i');
  add('wa', 'x', 'wa'); add('wo', 'x', 'o'); add('wi', 'x', 'wi'); add('we', 'x', 'we');
  add('ya', 'x', 'ya'); add('yu', 'x', 'yu'); add('yo', 'x', 'yo'); add('ye', 'x', 'ye');
  const yoon = { ky: 'k', gy: 'g', ny: 'n', hy: 'h', my: 'm', ry: 'r', by: 'b', py: 'p', dy: 'd', ty: 't' };
  for (const [c, l] of Object.entries(yoon)) {
    add(c + 'a', l, 'ya'); add(c + 'u', l, 'yu'); add(c + 'o', l, 'yo'); add(c + 'e', l, 'ye');
  }

  const KEYS = Object.keys(SYL).sort((a, b) => b.length - a.length);
  const VOWELS = new Set(['a', 'i', 'u', 'e', 'o']);
  const SOKUON_CONSONANTS = new Set(['k', 's', 't', 'p', 'c', 'g', 'd', 'b', 'z', 'j', 'h', 'f', 'm', 'r', 'y', 'w']);
  const TENSE = {
    [L.k]: L.kk, [L.t]: L.tt, [L.p]: L.pp, [L.s]: L.ss,
    [L.g]: L.kk, [L.d]: L.tt, [L.b]: L.pp, [L.j]: L.jj,
  };
  const MACRON = {
    'ā': 'aa', 'ī': 'ii', 'ū': 'uu', 'ē': 'ee', 'ō': 'ou',
    'â': 'aa', 'î': 'ii', 'û': 'uu', 'ê': 'ee', 'ô': 'ou',
  };

  const nFinal = (next) => (next && 'mbp'.includes(next) ? T.m : T.n);
  const sokuonFinal = (next) => (next === 'p' ? T.b : T.s);
  // ん 뒤에서 된소리가 되는 자음 (Apple 표기 기준)
  const TENSE_AFTER_N = { [L.k]: L.kk, [L.t]: L.tt, [L.p]: L.pp, [L.ch]: L.jj };

  // 마지막 글자에 받침 추가. 이미 받침이 있거나 한글이 아니면 false.
  function addFinalToString(str, t) {
    const last = str.slice(-1);
    const d = decompose(last);
    if (!d || d.t !== 0) return null;
    return str.slice(0, -1) + compose(d.l, d.v, t);
  }

  /**
   * 로마자 덩어리 하나를 한글로. 해석할 수 없으면 null.
   * ctx.next: 바로 뒤에 오는 글자(다음 단어 첫 글자) — ん 동화, 단어 끝 촉음 판단용
   * ctx.tense: 앞 단어 끝의 촉음 때문에 첫 자음을 된소리로
   * 반환: { text, tenseNext, danglingN, leadingSokuon }
   *   tense 값: false | 'sokuon' | 'n'
   */
  function convertChunk(raw, ctx = {}) {
    const w = raw.toLowerCase().replace(/[āīūēōâîûêô]/g, (c) => MACRON[c]).replace(/[’']/g, "'");
    const out = [];
    let tense = ctx.tense || false;
    let danglingN = false;
    let leadingSokuon = '';
    let tenseNext = false;
    let i = 0;
    while (i < w.length) {
      const c = w[i];
      if (c === "'") { i += 1; continue; }
      const next = i + 1 < w.length ? w[i + 1] : ctx.next || '';
      const isLast = i === w.length - 1;

      // ん
      // 단어 끝의 n 은 항상 ん (jibun|o → 지분|오)
      if (c === 'n' && (isLast || next === "'" || (!VOWELS.has(next) && next !== 'y'))) {
        const t = nFinal(next);
        if (out.length && decompose(out[out.length - 1]).t === 0) {
          const d = decompose(out[out.length - 1]);
          out[out.length - 1] = compose(d.l, d.v, t);
        } else if (out.length === 0) {
          danglingN = true; // 앞 단어에 붙여야 함
        } else {
          out.push(compose(L.x, V.eu, T.ng));
        }
        // ん 뒤 된소리는 같은 단어 안에서만 (tan|to → 탄토)
        if (i + 1 < w.length) tense = 'n';
        i += 1;
        continue;
      }
      if (c === 'm' && 'bpm'.includes(w[i + 1] || '#') && out.length) {
        const d = decompose(out[out.length - 1]);
        if (d.t === 0) { out[out.length - 1] = compose(d.l, d.v, T.m); i += 1; continue; }
      }

      // 촉음: 같은 자음 반복 / tch / 단어 끝 자음 + 다음 단어가 같은 자음
      if (
        SOKUON_CONSONANTS.has(c) &&
        (next === c || (c === 't' && next === 'c') || (isLast && next && next === c))
      ) {
        if (out.length === 0) {
          leadingSokuon = next; // 앞 단어 마지막 글자에 받침을 붙여야 함
        } else {
          const d = decompose(out[out.length - 1]);
          if (d.t === 0) out[out.length - 1] = compose(d.l, d.v, sokuonFinal(next));
        }
        if (isLast) tenseNext = 'sokuon';
        else tense = 'sokuon';
        i += 1;
        continue;
      }

      const key = KEYS.find((k) => w.startsWith(k, i));
      if (!key) return null;
      let [l, v] = SYL[key];
      if (tense === 'sokuon' && TENSE[l] !== undefined) l = TENSE[l];
      else if (tense === 'n' && TENSE_AFTER_N[l] !== undefined) l = TENSE_AFTER_N[l];
      tense = false;
      out.push(compose(l, v));
      i += key.length;
    }
    return { text: out.join(''), tenseNext, danglingN, leadingSokuon };
  }

  const LATIN_RE = /[A-Za-zĀāĪīŪūĒēŌōÂâÎîÛûÊêÔô'’]+/g;

  // 앞 단어에 붙여 쓰는 조사·어미·접미사.
  // Apple 의 로마자(ja-Latn)와 한글(ja-Hang) 발음 20곡 931줄을 비교해 한글 쪽에서 붙여 쓰는 비율이 높은 것만 골랐다.
  const PARTICLES = new Set([
    'no', 'ni', 'o', 'wo', 'ga', 'wa', 'mo', 'de', 'na', 'to', 'yo', 'da', 'dake', 'ka', 'ne', 'sa',
    'kara', 'mama', 'ja', 'made', 'yori', 'demo', 'n', 'tte', 'sae', 'nara', 'desu', 'nante', 'koso',
    'ze', 'zo', 'ya', 'kedo', 'keredo', 'mitai', 'nado', 'bakari', 'e', 'he', 'shika', 'datte',
    'datta', 'darou', 'deshou', 'nanka', 'sama', 'san', 'kun', 'chan', 'tachi', 'you',
  ]);
  /** 로마자 조각의 첫 단어가 조사라서 앞 단어에 붙여 써야 하는지 */
  const startsWithParticle = (text) => {
    const m = (text || '').trim().match(/^[A-Za-z']+/);
    return !!m && PARTICLES.has(m[0].toLowerCase());
  };
  const JAPANESE_RE = /[぀-ヿ㐀-鿿豈-﫿ｦ-ﾟ]/;

  /**
   * 여러 조각(단어 span 들, 또는 줄 하나)을 이어서 변환한다.
   * pieces: 문자열 배열 (span 하나당 하나)
   * opts.keepWords: 바꾸지 않을 라틴 단어 집합(소문자) — 원문에 그대로 있는 영어 단어
   * opts.koreanSpacing: 조각 안에서 조사 앞 공백을 없앤다 (muteki no → 무테키노, doko ni iku → 도코니 이쿠)
   * 반환: 변환된 문자열 배열 (길이 동일)
   */
  function convertPieces(pieces, opts = {}) {
    const keep = opts.keepWords || new Set();
    // 모든 라틴 토큰을 순서대로 모은 뒤 앞뒤 문맥을 알 수 있게 한다.
    const tokens = [];
    pieces.forEach((p, pi) => {
      for (const m of p.matchAll(LATIN_RE)) tokens.push({ pi, start: m.index, raw: m[0] });
    });
    let carryTense = false;
    const results = tokens.map((tok, idx) => {
      const nextTok = tokens[idx + 1];
      const nextChar = nextTok ? nextTok.raw[0].toLowerCase() : '';
      if (keep.has(tok.raw.toLowerCase().replace(/[’']/g, "'"))) {
        carryTense = false;
        return { ...tok, text: tok.raw };
      }
      const r = convertChunk(tok.raw, { next: nextChar, tense: carryTense });
      carryTense = r ? r.tenseNext : false;
      if (!r) return { ...tok, text: tok.raw };
      return { ...tok, text: r.text, converted: true, danglingN: r.danglingN, leadingSokuon: r.leadingSokuon, nextChar };
    });

    // 같은 조각 안에서 공백만 사이에 둔 조사는 앞 단어에 붙인다.
    if (opts.koreanSpacing) {
      for (let k = 1; k < results.length; k++) {
        const r = results[k];
        const prev = results[k - 1];
        if (!r.converted || !prev.converted || prev.pi !== r.pi) continue;
        if (!PARTICLES.has(r.raw.toLowerCase())) continue;
        const gap = pieces[r.pi].slice(prev.start + prev.raw.length, r.start);
        if (/^\s+$/.test(gap)) r.attachFrom = prev.start + prev.raw.length;
      }
    }

    // 겹자음으로 시작하는 토큰(u|tto)은 앞 토큰 끝에 촉음 받침을 붙인다.
    for (let k = 1; k < results.length; k++) {
      const r = results[k];
      if (!r.leadingSokuon) continue;
      const merged = addFinalToString(results[k - 1].text, sokuonFinal(r.leadingSokuon));
      if (merged) results[k - 1].text = merged;
    }

    // 단독 ん(n) 을 앞 토큰에 붙인다.
    for (let k = 0; k < results.length; k++) {
      const r = results[k];
      if (!r.danglingN) continue;
      const prev = results[k - 1];
      // 바로 앞이 같은 조각이거나 인접한 조각일 때만 붙인다.
      const merged = prev && addFinalToString(prev.text, nFinal(r.text ? '' : r.nextChar));
      if (merged) prev.text = merged;
      else r.text = compose(L.x, V.eu, T.ng) + (r.text || '');
    }

    const out = pieces.slice();
    // 뒤에서부터 치환해야 인덱스가 안 꼬인다.
    for (let k = results.length - 1; k >= 0; k--) {
      const r = results[k];
      const s = out[r.pi];
      const from = r.attachFrom !== undefined ? r.attachFrom : r.start; // 조사면 앞 공백까지 지움
      out[r.pi] = s.slice(0, from) + r.text + s.slice(r.start + r.raw.length);
    }
    for (let k = 0; k < out.length; k++) {
      out[k] = out[k].replace(/[？！]/g, (c) => (c === '？' ? '?' : '!'));
    }
    return out;
  }

  /** 원문 텍스트에서 '바꾸지 말아야 할' 라틴 단어 집합을 만든다. */
  function latinWordsOf(originalText) {
    const set = new Set();
    for (const m of (originalText || '').matchAll(LATIN_RE)) set.add(m[0].toLowerCase().replace(/[’']/g, "'"));
    return set;
  }

  /** 문자열 하나 변환 (테스트/디버그용) */
  function convert(text, opts) {
    return convertPieces([text], opts)[0];
  }

  return { convert, convertPieces, latinWordsOf, startsWithParticle, JAPANESE_RE };
})();

if (typeof module !== 'undefined') module.exports = RomajiToHangul;
