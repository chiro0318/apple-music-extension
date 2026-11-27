// ==UserScript==
// @name         Apple Music Lyrics Plus
// @namespace    https://music.apple.com/
// @version      0.5.4
// @description  Apple Music 웹 가사를 보기 좋게: '발음을 크게', 블러 없애기, 한글 발음이 없는 곡에 로마자 발음 대체 + 한글 변환
// @match        https://music.apple.com/*
// @match        https://beta.music.apple.com/*
// @run-at       document-start
// @grant        none
// @sandbox      raw
// @homepageURL  https://github.com/chiro0318/apple-music-extension
// @supportURL   https://github.com/chiro0318/apple-music-extension/issues
// @updateURL    https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/apple-music-lyrics-plus.user.js
// @downloadURL  https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/apple-music-lyrics-plus.user.js
// ==/UserScript==

/*
 * Apple Music 웹 가사 DOM 구조 (musickit-components, Stencil 웹 컴포넌트)
 *
 *  amp-lyrics                                (light DOM, Svelte 앱이 생성)
 *   └ #shadow → amp-lyrics-display-time-synced (싱크 가사) | amp-lyrics-display-static (발음 없음)
 *       └ #shadow                                ← Apple 이 줄 스타일을 넣는 곳, 우리 스타일도 여기에
 *           amp-lyrics-display-synced-line       ← 가사 한 줄 (자체 shadow DOM 없음)
 *             ruby.display-synced-line
 *               button.line
 *                 div.primary-vocals
 *                   span.group(.show-supplementary)   ← 단어 하나
 *                     div.main            원문
 *                     rt.supplementary    발음 (단어별, 발음 표시 시 group 에 show-supplementary)
 *                 div.static-supplementary(.is-visible)  발음 (줄 단위, 단어 타이밍 없을 때)
 *                 div.secondary           번역
 *                 div.background-vocals   배경 보컬 (현재 줄만)
 *
 *  가사 표시/가리기 메뉴:
 *   amp-contextual-menu-button.lyrics-translation-button
 *     .config = { parentElement, items: [ {번역 표시/가리기}, {발음 표시/가리기} ] }
 *   items 는 { label, icon(SVG 문자열), action, disabled } 형태.
 *
 *  가사 데이터:
 *   amp-lyrics 가 MusicKit.getInstance().api.music() 으로
 *     /v1/catalog/{sf}/songs/{id}/syllable-lyrics?l[lyrics]=ko&l[script]=ko-Hang&extend=ttmlLocalizations
 *   를 요청한다. 발음은 TTML 의 <iTunesMetadata><transliterations><transliteration xml:lang="ja-Hang">.
 *   한글 발음(ja-Hang)이 없는 곡도 l[script]=ko-Latn 으로 다시 요청하면 로마자(ja-Latn)가 오는 경우가 많다.
 *   → api.music 을 감싸서 한글 발음이 없으면 로마자를 받아와 끼워 넣고, 설정에 따라 한글로 변환한다.
 */

(() => {
  'use strict';

  const VERSION = '0.5.4';
  const TAG = '[AM Lyrics+]';

  // 가사 줄(amp-lyrics-display-synced-line)을 자기 shadow root 안에 렌더링하는 컴포넌트들
  const LINE_CONTAINER_TAGS = new Set(['amp-lyrics-display-time-synced', 'amp-lyrics-display-static']);
  const LYRICS_TAG = 'amp-lyrics';
  const MENU_BUTTON_TAG = 'amp-contextual-menu-button';
  const LYRICS_MENU_CLASS = 'lyrics-translation-button';
  const STYLE_ATTR = 'data-amlp-style';
  const SOURCE_ATTR = 'amlpSource'; // 우리가 넣은 transliteration 표시

  const log = (...args) => console.info(TAG, ...args);

  // 실행 여부 표시. DOM 은 격리된 컨텍스트와도 공유되므로 페이지 쪽에서 상태를 확인할 수 있다.
  //   <html data-amlp-loaded="0.5.4 started | musickit | no-musickit">
  //   no-musickit 이 계속되면 페이지가 아닌 격리된 컨텍스트에서 실행 중이라는 뜻 (MusicKit 이 안 보임)
  const markLoaded = (status) => {
    try {
      document.documentElement.setAttribute('data-amlp-loaded', `${VERSION} ${status}`);
    } catch {
      /* ignore */
    }
  };
  markLoaded('started');
  const warn = (...args) => console.warn(TAG, ...args);

  // ---------------------------------------------------------------------------
  // 설정 (localStorage)
  // ---------------------------------------------------------------------------
  function readBool(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v === '1';
    } catch {
      return fallback;
    }
  }

  function writeBool(key, value) {
    try {
      localStorage.setItem(key, value ? '1' : '0');
    } catch {
      /* private mode 등 */
    }
  }

  const KEY_BIG = 'amlp:bigPronunciation';
  const KEY_PRON_HANGUL = 'amlp:romajiToHangul'; // 이름은 예전 그대로 (저장값 호환)
  const KEY_NO_BLUR = 'amlp:noBlur';

  const state = {
    big: readBool(KEY_BIG, false), // 발음을 크게
    pronHangul: readBool(KEY_PRON_HANGUL, true), // 발음 표기: true = 한글, false = 로마자
    noBlur: readBool(KEY_NO_BLUR, false), // 현재 줄이 아닌 가사의 블러 없애기
  };

  // ---------------------------------------------------------------------------
  // 로마자 → 한글 변환기 (원본: src/romaji-to-hangul.js, scripts/build.mjs 로 동기화)
  // ---------------------------------------------------------------------------
  // ==== BEGIN romaji-to-hangul.js ====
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
  // ==== END romaji-to-hangul.js ====

  // ---------------------------------------------------------------------------
  // 문구 / 아이콘
  // ---------------------------------------------------------------------------
  const isKorean = () =>
    (document.documentElement.lang || navigator.language || '').toLowerCase().startsWith('ko');

  const TEXT = {
    bigOn: ['발음을 크게', 'Large Pronunciation'],
    bigOff: ['발음 원래 크기로', 'Normal Pronunciation'],
    toHangul: ['발음을 한글로', 'Pronunciation in Hangul'],
    toRomaji: ['발음을 로마자로', 'Pronunciation in Romaji'],
    convertedNote: ['로마자에서 자동 변환됨', 'Converted from romaji automatically'],
    blurOff: ['블러 없애기', 'Remove Blur'],
    blurOn: ['블러 켜기', 'Restore Blur'],
  };
  const t = (key) => TEXT[key][isKorean() ? 0 : 1];

  // 메뉴 아이콘은 Apple 쪽 sanitizer 를 통과해야 하므로 svg/rect/path 만 사용.
  const ICON_BIG =
    '<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">' +
    '<rect x="1" y="2" width="14" height="6" rx="2"/>' +
    '<rect x="3" y="10.5" width="10" height="3" rx="1.5"/></svg>';
  const ICON_NORMAL =
    '<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">' +
    '<rect x="3" y="2.5" width="10" height="3" rx="1.5"/>' +
    '<rect x="1" y="8" width="14" height="6" rx="2"/></svg>';
  // 블러: 흐린 원 + 또렷한 원 / 또렷한 원만
  const ICON_BLUR_OFF =
    '<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">' +
    '<circle cx="8" cy="8" r="6.5" fill-opacity="0.3"/><circle cx="8" cy="8" r="3.5"/></svg>';
  const ICON_BLUR_ON =
    '<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">' +
    '<circle cx="8" cy="8" r="6.5" fill-opacity="0.15"/><circle cx="8" cy="8" r="5" fill-opacity="0.3"/>' +
    '<circle cx="8" cy="8" r="3.5" fill-opacity="0.5"/></svg>';
  // 좌우 화살표 (표기 전환)
  const ICON_SWAP =
    '<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M11 1.5 15 5l-4 3.5V6H3V4h8V1.5Z"/>' +
    '<path d="M5 7.5 1 11l4 3.5V12h8v-2H5V7.5Z"/></svg>';

  // ---------------------------------------------------------------------------
  // 1) 발음을 크게 — 가사 컨테이너 shadow root 에 넣을 CSS
  //   Apple 쪽 줄 스타일과 같은 root 에 들어가므로 순서와 관계없이 !important 로 이긴다.
  //   Apple 의 애니메이션이 남기는 인라인 max-height 등도 !important 로 덮는다.
  // ---------------------------------------------------------------------------
  const BIG_PRONUNCIATION_CSS = `
/* ── 단어별 발음(ruby): 발음을 위로, 원문 크기와 맞바꿈 ───────────────── */
.group.show-supplementary:has(> .supplementary) {
  display: inline-flex !important;
  flex-direction: column-reverse !important;
  align-items: flex-start !important;
}
.display-synced-line.is-secondary-vocalist .group.show-supplementary:has(> .supplementary) {
  align-items: flex-end !important;
}
.primary-vocals .group.show-supplementary > .supplementary {
  font-size: var(--lyrics-line-font-size, 22px) !important;
  line-height: var(--lyrics-line-line-height, 1.1818181818) !important;
  max-height: none !important;
  margin-top: 0 !important;
  margin-bottom: 0.15em !important;
}
.primary-vocals .group.show-supplementary:has(> .supplementary) > .main {
  font-size: var(--lyrics-line-supplementary-font-size, 15px) !important;
  line-height: var(--lyrics-line-supplementary-line-height, 1.2em) !important;
}

/* 배경 보컬(현재 줄에서만 보임)도 같은 방식으로 */
.background-vocals .group.show-supplementary > .supplementary {
  font-size: var(--lyrics-line-bg-font-size, 14px) !important;
  line-height: var(--lyrics-line-bg-line-height, 1.2em) !important;
  max-height: none !important;
  margin-top: 0 !important;
  margin-bottom: 0.1em !important;
}
.background-vocals .group.show-supplementary:has(> .supplementary) > .main {
  font-size: var(--lyrics-line-subsidiary-font-size, 13px) !important;
  line-height: var(--lyrics-line-subsidiary-line-height, 1.2em) !important;
}

/* ── 줄 단위 발음(static-supplementary): 줄 맨 위로, 원문 크기와 맞바꿈 ── */
.line:has(> .static-supplementary.is-visible) {
  display: inline-flex !important;
  flex-direction: column !important;
  align-items: flex-start !important;
}
.display-synced-line.is-secondary-vocalist .line:has(> .static-supplementary.is-visible) {
  align-items: flex-end !important;
}
.line > .static-supplementary.is-visible {
  order: -1 !important;
  font-size: var(--lyrics-line-font-size, 22px) !important;
  line-height: var(--lyrics-line-line-height, 1.1818181818) !important;
  max-height: none !important;
  margin-top: 0 !important;
  margin-bottom: 0.15em !important;
}
.line:has(> .static-supplementary.is-visible) > .primary-vocals {
  font-size: var(--lyrics-line-supplementary-font-size, 15px) !important;
  line-height: var(--lyrics-line-supplementary-line-height, 1.2em) !important;
}
`;

  // ---------------------------------------------------------------------------
  // 2) 블러 없애기
  //   amp-lyrics 가 자동 스크롤 중에 --inactive-gaussian-blur: 2px 를 걸고,
  //   가사 컨테이너 shadow CSS 가 현재 줄이 아닌 줄에 filter: blur(var(--inactive-gaussian-blur)) 를 준다.
  // ---------------------------------------------------------------------------
  const NO_BLUR_CSS = `
amp-lyrics-display-synced-line {
  filter: none !important;
}
`;

  // ---------------------------------------------------------------------------
  // 발음 띄어쓰기 (항상 적용)
  //   일본어 원문엔 띄어쓰기가 없어 Apple 은 단어(timing 조각)를 간격 없이 붙여 그린다.
  //   그런데 발음 데이터(TTML)에는 조각 사이 공백으로 띄어쓰기가 들어 있고, Apple 파서도
  //   line.pronunciationProps.words[i].hasTrailingWhitespace 로 갖고 있다. 이걸 group 에
  //   data-amlp-space 로 옮겨 붙이고, 그 group 의 발음 뒤에만 간격을 준다.
  //   → '무테키노 에가오데 아라스 메디아' (조각마다 띄우면 '에가오 데', '메디 아' 가 된다)
  // ---------------------------------------------------------------------------
  const SPACE_ATTR = 'data-amlp-space';
  const SPACING_CSS = `
.group.show-supplementary[${SPACE_ATTR}] > .supplementary {
  padding-inline-end: 0.3em !important;
}
`;

  const currentCss = () =>
    SPACING_CSS + (state.big ? BIG_PRONUNCIATION_CSS : '') + (state.noBlur ? NO_BLUR_CSS : '');

  /** 가사 줄 하나의 단어 group 에 발음 띄어쓰기 표시를 붙인다. */
  function markLine(lineEl) {
    const line = lineEl.line;
    const words = line && line.lineProps && line.lineProps.words;
    const pron = line && line.pronunciationProps && line.pronunciationProps.words;
    const groups = lineEl.querySelectorAll('.primary-vocals > .group');
    if (lineEl.__amlpLine === line && lineEl.__amlpGroups === groups.length) return;
    lineEl.__amlpLine = line;
    lineEl.__amlpGroups = groups.length;
    if (!words || !pron || !groups.length) return;
    // Apple 은 begin/end 가 0 인 단어는 group 을 만들지 않는다 (getWordGroups 와 같은 순서)
    const index = [];
    words.forEach((w, o) => {
      if (!(w.begin === 0 && w.end === 0)) index.push(o);
    });
    groups.forEach((g, k) => {
      const p = pron[index[k]];
      const space = !!(p && p.hasTrailingWhitespace) && k < groups.length - 1;
      if (g.hasAttribute(SPACE_ATTR) !== space) g.toggleAttribute(SPACE_ATTR, space);
    });
  }

  function markLines(root) {
    for (const el of root.querySelectorAll('amp-lyrics-display-synced-line')) markLine(el);
  }

  /** 가사 컨테이너 shadow root 의 변화를 지켜보다가 띄어쓰기 표시를 다시 붙인다. */
  function observeContainer(root) {
    if (root.__amlpObserver) return;
    let pending = false;
    root.__amlpObserver = new MutationObserver(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        markLines(root);
        updateFooters(root);
      });
    });
    root.__amlpObserver.observe(root, { childList: true, subtree: true });
  }

  // root: ShadowRoot 또는 document
  function ensureStyle(root, css = currentCss()) {
    if (!root) return;
    const parent = root === document ? document.head : root;
    if (!parent) return;
    // ShadowRoot 에서는 :scope 가 동작하지 않으므로 직계 자식을 직접 찾는다.
    let style = null;
    for (const child of parent.children) {
      if (child.localName === 'style' && child.hasAttribute(STYLE_ATTR)) {
        style = child;
        break;
      }
    }
    if (!style) {
      style = document.createElement('style');
      style.setAttribute(STYLE_ATTR, '');
      parent.appendChild(style);
    }
    if (style.textContent !== css) style.textContent = css;
  }

  // ---------------------------------------------------------------------------
  // 로마자에서 변환한 발음 안내
  //   가사 맨 아래 작사가 영역(amp-lyrics-display-footer, shadow DOM)에 Apple 이
  //   ✨ 'AI 생성 발음' 배지를 보여준다 (TTML 의 automaticallyCreated="true").
  //   우리가 로마자를 한글로 바꾼 곡이면 그 배지 아래에 '로마자에서 자동 변환됨' 을 덧붙인다.
  // ---------------------------------------------------------------------------
  const FOOTER_TAG = 'amp-lyrics-display-footer';
  const CONVERTED_ATTR = 'data-amlp-converted';
  /** amp-lyrics 요소 → 지금 보여주는 곡의 catalogId (lyricsReady 이벤트로 기록) */
  const hostCatalog = new WeakMap();

  const footerCss = () => `
:host([${CONVERTED_ATTR}]) .footer__badge::after {
  content: ${JSON.stringify(t('convertedNote'))};
  display: block;
  margin-top: 0.35em;
  font-size: 0.9em;
  opacity: 0.7;
}
`;

  /** shadow root 에서 위로 올라가며 이 가사가 속한 amp-lyrics 요소를 찾는다. */
  function lyricsHostOf(root) {
    let r = root;
    while (r && r.host) {
      if (r.host.localName === LYRICS_TAG) return r.host;
      r = r.host.getRootNode();
    }
    return null;
  }

  function isConvertedHost(host) {
    if (!host) return false;
    const id = hostCatalog.get(host) || host.catalogId;
    const info = id && songInfo.get(String(id));
    return !!(info && info.served === 'romaji-hangul');
  }

  function updateFooters(root) {
    const converted = isConvertedHost(lyricsHostOf(root));
    for (const footer of root.querySelectorAll(FOOTER_TAG)) {
      if (footer.shadowRoot) ensureStyle(footer.shadowRoot, footerCss());
      const on = converted && !!footer.showPronunciation;
      if (footer.hasAttribute(CONVERTED_ATTR) !== on) footer.toggleAttribute(CONVERTED_ATTR, on);
    }
  }

  // 가사 컨테이너가 만들어지는 즉시 주입 (페이지 컨텍스트에서 실행될 때)
  try {
    const origAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = origAttachShadow.call(this, init);
      if (LINE_CONTAINER_TAGS.has(this.localName)) {
        try {
          ensureStyle(root);
          observeContainer(root);
        } catch (e) {
          warn('style inject failed', e);
        }
      }
      return root;
    };
  } catch (e) {
    warn('attachShadow hook failed; falling back to polling only', e);
  }

  // 주기적으로 가사 트리를 훑어서 누락분 주입 + 설정 변경 반영
  function walk(root) {
    for (const el of root.querySelectorAll('*')) {
      const sr = el.shadowRoot;
      if (!sr) continue;
      if (LINE_CONTAINER_TAGS.has(el.localName)) {
        ensureStyle(sr);
        observeContainer(sr);
        markLines(sr);
        updateFooters(sr);
      }
      walk(sr);
    }
  }

  function scan() {
    for (const host of document.querySelectorAll(LYRICS_TAG)) {
      if (host.shadowRoot) walk(host.shadowRoot);
    }
  }

  function setNoBlur(value) {
    state.noBlur = !!value;
    writeBool(KEY_NO_BLUR, state.noBlur);
    scan();
    refreshMenus();
    log('no blur:', state.noBlur);
  }

  function setBig(value) {
    state.big = !!value;
    writeBool(KEY_BIG, state.big);
    document.documentElement.toggleAttribute('data-amlp-big-pronunciation', state.big);
    scan();
    refreshMenus();
    log('big pronunciation:', state.big);
  }

  // ---------------------------------------------------------------------------
  // 3) 발음 표기 — 한글 / 로마자 전환
  //   한글 모드: Apple 한글 발음 그대로, 없으면 로마자를 받아와 한글로 변환
  //   로마자 모드: Apple 로마자 발음으로 교체 (없으면 한글 그대로)
  // ---------------------------------------------------------------------------
  const LYRICS_PATH_RE = /\/songs\/([^/?]+)\/(?:syllable-)?lyrics(?:\?|$)/;
  /**
   * catalogId → { hasHangul, hasRomaji, latnTtml, served }
   *   hasHangul: Apple 한글 발음 있음 / hasRomaji: Apple 로마자 발음 있음 (undefined = 아직 모름)
   *   latnTtml: 로마자 TTML 캐시 (null = 없음)
   *   served: 마지막으로 보여준 발음 'apple' | 'romaji' | 'romaji-hangul' | 'none'
   */
  const songInfo = new Map();
  let currentCatalogId = null;
  const stats = { lyricsRequests: 0, romajiFallbacks: 0, noPronunciation: 0 };

  const parseXml = (s) => {
    const doc = new DOMParser().parseFromString(s, 'application/xml');
    return doc.getElementsByTagName('parsererror').length ? null : doc;
  };
  const firstTransliteration = (doc) => doc.getElementsByTagName('transliteration')[0] || null;

  function lineTextByKey(doc) {
    const map = new Map();
    for (const p of doc.getElementsByTagName('p')) {
      const key = p.getAttribute('itunes:key');
      if (key) map.set(key, p.textContent || '');
    }
    return map;
  }

  /** transliteration 안의 로마자 텍스트를 한글로 바꾼다. (doc 을 직접 수정) */
  function convertTransliteration(tl, originalLines) {
    for (const textEl of tl.getElementsByTagName('text')) {
      const keep = RomajiToHangul.latinWordsOf(originalLines.get(textEl.getAttribute('for')));
      const nodes = [];
      const walker = textEl.ownerDocument.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n.nodeValue.trim()) nodes.push(n);
      }
      if (!nodes.length) continue;
      const hasSpans = textEl.getElementsByTagName('span').length > 0;

      // span 사이 공백: 다음 span 이 조사로 시작하면 지운다 (egao␣de → 에가오데, kimi␣wa → 키미와)
      if (hasSpans) {
        const gaps = [];
        const w2 = textEl.ownerDocument.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
        for (let n = w2.nextNode(); n; n = w2.nextNode()) {
          if (!n.nodeValue.trim()) gaps.push(n);
        }
        for (const gap of gaps) {
          const next = gap.nextSibling;
          const word = next && next.nodeType === 1 ? (next.textContent || '').trim().split(/\s+/)[0] : '';
          if (word && !keep.has(word.toLowerCase()) && RomajiToHangul.startsWithParticle(word)) {
            gap.parentNode.removeChild(gap);
          }
        }
      }

      const converted = RomajiToHangul.convertPieces(
        nodes.map((n) => n.nodeValue),
        { keepWords: keep, koreanSpacing: true },
      );
      nodes.forEach((n, i) => (n.nodeValue = converted[i]));
    }
    const lang = (tl.getAttribute('xml:lang') || 'ja-Latn').replace(/-Latn$/, '-Hang');
    tl.setAttribute('xml:lang', lang);
  }

  /** 원본 TTML 에 로마자 TTML 의 transliterations 를 이식한 문자열을 돌려준다. */
  function buildTtml(originalTtml, latnTtml, toHangul) {
    const doc = parseXml(originalTtml);
    const latnDoc = parseXml(latnTtml);
    if (!doc || !latnDoc) return null;
    const srcList = latnDoc.getElementsByTagName('transliterations')[0];
    if (!srcList || !firstTransliteration(latnDoc)) return null;

    const imported = doc.importNode(srcList, true);
    const tl = firstTransliteration(imported);
    if (toHangul) convertTransliteration(tl, lineTextByKey(doc));
    tl.setAttribute(SOURCE_ATTR, toHangul ? 'romaji-hangul' : 'romaji');
    // 한글로 바꾼 건 기계 변환이므로 자동 생성 표시 (Apple 이 ✨ 배지를 띄운다).
    // 로마자 그대로면 Apple 원래 값을 유지한다.
    if (toHangul) tl.setAttribute('automaticallyCreated', 'true');

    const existing = doc.getElementsByTagName('transliterations')[0];
    if (existing) {
      existing.parentNode.replaceChild(imported, existing);
    } else {
      const meta = doc.getElementsByTagName('iTunesMetadata')[0];
      if (!meta) return null;
      meta.appendChild(imported);
    }
    return new XMLSerializer().serializeToString(doc);
  }

  function withTtml(res, key, ttml) {
    const item = res.data.data[0];
    const newItem = { ...item, attributes: { ...item.attributes, [key]: ttml } };
    const newData = { ...res.data, data: [newItem, ...res.data.data.slice(1)] };
    return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { data: newData });
  }

  /** 로마자 TTML 을 받아 캐시한다. 없으면 null. */
  async function loadLatn(catalogId, script, refetch) {
    const info = songInfo.get(catalogId) || {};
    if (info.latnTtml !== undefined) return info.latnTtml;
    const lang = script.split('-')[0];
    let latn = null;
    try {
      const fb = await refetch(`${lang}-Latn`);
      const fa = fb && fb.data && fb.data.data && fb.data.data[0] && fb.data.data[0].attributes;
      const t = fa && (fa.ttmlLocalizations || fa.ttml);
      const d = t && parseXml(t);
      if (d && firstTransliteration(d)) latn = t;
    } catch (e) {
      warn('romaji fetch failed', e);
    }
    songInfo.set(catalogId, { ...(songInfo.get(catalogId) || {}), latnTtml: latn, hasRomaji: !!latn });
    return latn;
  }

  async function enhanceLyrics(res, catalogId, script, refetch) {
    stats.lyricsRequests += 1;
    const attrs = res && res.data && res.data.data && res.data.data[0] && res.data.data[0].attributes;
    if (!attrs) return res;
    const key = typeof attrs.ttmlLocalizations === 'string' ? 'ttmlLocalizations' : 'ttml';
    const ttml = attrs[key];
    if (typeof ttml !== 'string' || !ttml) return res;

    const doc = parseXml(ttml);
    const tl = doc && firstTransliteration(doc);
    const hasHangul = !!(tl && !tl.hasAttribute(SOURCE_ATTR));
    songInfo.set(catalogId, { ...(songInfo.get(catalogId) || {}), hasHangul });

    const served = (v) => songInfo.set(catalogId, { ...(songInfo.get(catalogId) || {}), served: v });

    if (hasHangul && state.pronHangul) {
      // Apple 한글 그대로. 메뉴에 '로마자로' 를 보여줄 수 있는지 뒤에서 확인만 해 둔다.
      served('apple');
      loadLatn(catalogId, script, refetch).then(() => refreshMenus());
      return res;
    }

    const latn = await loadLatn(catalogId, script, refetch);
    if (!latn) {
      if (!hasHangul) stats.noPronunciation += 1;
      served(hasHangul ? 'apple' : 'none');
      return res; // 로마자가 없으면 원본 그대로 (한글이 있으면 한글, 없으면 발음 없음)
    }

    // 한글 모드 + Apple 한글 없음 → 로마자를 한글로 변환 / 로마자 모드 → 로마자 그대로
    const toHangul = state.pronHangul;
    const out = buildTtml(ttml, latn, toHangul);
    if (!out) return res;
    served(toHangul ? 'romaji-hangul' : 'romaji');
    if (!hasHangul) stats.romajiFallbacks += 1;
    log(`song ${catalogId}: pronunciation → ${toHangul ? 'romaji → Hangul' : 'romaji'}`);
    return withTtml(res, key, out);
  }

  /**
   * 보컬(agent) ID 바로잡기.
   *   Apple 화면은 agent 가 'v1' 이 아닌 줄을 두 번째 보컬로 보고 오른쪽 정렬 + 듀엣 레이아웃(폭 60%)으로 그린다.
   *   그런데 일부 곡은 보컬이 한 명인데 ID 가 'voice1' 같은 식이라 가사 전체가 오른쪽으로 쏠린다.
   *   (예: Vivid BAD SQUAD 'Fire Dance')
   *   - agent 가 하나뿐이면 → 'v1'
   *   - 'voiceN' 형식이면 → 'vN'
   * 바뀐 게 없으면 원래 문자열을 그대로 돌려준다.
   */
  function normalizeAgents(ttml) {
    if (!/ttm:agent/.test(ttml)) return ttml;
    const doc = parseXml(ttml);
    if (!doc) return ttml;
    const agentEls = [...doc.getElementsByTagName('ttm:agent')];
    const ids = agentEls.map((a) => a.getAttribute('xml:id')).filter(Boolean);
    const used = new Set();
    for (const el of doc.getElementsByTagName('*')) {
      const a = el.getAttribute('ttm:agent');
      if (a) used.add(a);
    }
    const map = new Map();
    const people = agentEls.filter((a) => a.getAttribute('type') !== 'other');
    if (used.size === 1 && !used.has('v1')) {
      map.set([...used][0], 'v1');
    } else if (people.length === 1 && !ids.includes('v1') && used.has(people[0].getAttribute('xml:id'))) {
      map.set(people[0].getAttribute('xml:id'), 'v1');
    }
    for (const id of new Set([...ids, ...used])) {
      const m = /^voice(\d+)$/i.exec(id);
      if (m && !map.has(id) && !ids.includes(`v${m[1]}`)) map.set(id, `v${m[1]}`);
    }
    if (!map.size) return ttml;
    for (const a of agentEls) {
      const id = a.getAttribute('xml:id');
      if (map.has(id)) a.setAttribute('xml:id', map.get(id));
    }
    for (const el of doc.getElementsByTagName('*')) {
      const a = el.getAttribute('ttm:agent');
      if (a && map.has(a)) el.setAttribute('ttm:agent', map.get(a));
    }
    log('agents normalized:', Object.fromEntries(map));
    return new XMLSerializer().serializeToString(doc);
  }

  /**
   * 한글 발음의 '떨어진 받침' 바로잡기.
   *   Apple 자동 생성 한글 발음에 받침이 글자와 합쳐지지 않은 채 들어 있는 경우가 있다.
   *   (예: 初星学園 'Star-Mine' 41번째 줄 '잇쓔ㄴ노' → '잇쓘노')
   *   받침 없는 한글 바로 뒤의 자음 자모(ㄱ~ㅎ)를 그 글자의 받침으로 합친다.
   */
  // 호환 자모(ㄱ U+3131 ~ ㅎ U+314E) → 종성 인덱스 (받침이 될 수 없는 ㄸ ㅃ ㅉ 은 0)
  const JAMO_TO_FINAL = [1, 2, 3, 4, 5, 6, 7, 0, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 0, 18, 19, 20, 21, 22, 0, 23, 24, 25, 26, 27];
  function mergeStrayFinals(text) {
    return text.replace(/([\uAC00-\uD7A3])([\u3131-\u314E])/g, (m, syl, jamo) => {
      const code = syl.charCodeAt(0) - 0xac00;
      const fin = JAMO_TO_FINAL[jamo.charCodeAt(0) - 0x3131];
      if (code % 28 !== 0 || !fin) return m; // 이미 받침이 있거나 받침이 될 수 없는 자모
      return String.fromCharCode(0xac00 + code + fin);
    });
  }

  function fixStrayJamo(ttml) {
    if (!/[\u3131-\u314E]/.test(ttml)) return ttml;
    const doc = parseXml(ttml);
    const tl = doc && firstTransliteration(doc);
    if (!tl) return ttml;
    let changed = 0;
    const walker = doc.createTreeWalker(tl, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const fixed = mergeStrayFinals(n.nodeValue);
      if (fixed !== n.nodeValue) {
        n.nodeValue = fixed;
        changed += 1;
      }
    }
    if (!changed) return ttml;
    log(`merged stray jamo in ${changed} place(s)`);
    return new XMLSerializer().serializeToString(doc);
  }

  /** 가사 응답의 TTML 을 고쳐서(바뀌었으면) 새 응답으로 돌려준다. */
  function mapTtml(res, fn) {
    const attrs = res && res.data && res.data.data && res.data.data[0] && res.data.data[0].attributes;
    if (!attrs) return res;
    const key = typeof attrs.ttmlLocalizations === 'string' ? 'ttmlLocalizations' : 'ttml';
    const ttml = attrs[key];
    if (typeof ttml !== 'string' || !ttml) return res;
    const fixed = fn(ttml);
    return fixed === ttml ? res : withTtml(res, key, fixed);
  }

  function wrapApi(api) {
    if (!api || api.__amlpWrapped || typeof api.music !== 'function') return;
    const orig = api.music;
    api.music = async function (path, params, ...rest) {
      let res = await orig.call(this, path, params, ...rest);
      try {
        const m = typeof path === 'string' && path.match(LYRICS_PATH_RE);
        if (!m) return res;
        res = mapTtml(res, normalizeAgents);
        res = mapTtml(res, fixStrayJamo);
        const script = params && params['l[script]'];
        // 발음 보강은 한글 표기를 요청한 경우만 (영어 UI 등은 Apple 이 이미 로마자를 준다)
        if (typeof script !== 'string' || !/-Hang$/.test(script)) return res;
        return await enhanceLyrics(res, decodeURIComponent(m[1]), script, (s) =>
          orig.call(this, path, { ...params, 'l[script]': s }, ...rest),
        );
      } catch (e) {
        warn('lyrics enhance failed', e);
        return res;
      }
    };
    api.__amlpWrapped = true;
    log('MusicKit api hooked');
  }

  function hookMusicKit() {
    try {
      const mk = window.MusicKit && window.MusicKit.getInstance && window.MusicKit.getInstance();
      if (!mk || !mk.api) return;
      wrapApi(mk.api);
      if (mk.api.v3) wrapApi(mk.api.v3);
    } catch (e) {
      warn('MusicKit hook failed', e);
    }
  }

  /**
   * 지금 떠 있는 가사를 다시 불러오게 한다.
   * amp-lyrics 는 catalogId 가 바뀔 때와 재생 곡이 바뀔 때만 가사를 다시 받는다.
   *  - catalogId 가 있으면: 잠깐 비웠다가 되돌린다.
   *  - 재생 화면처럼 catalogId 가 비어 있으면(null, 재생 곡 기준으로 동작): 현재 곡 id 를 잠깐 넣었다가
   *    원래 값으로 되돌린다. 되돌릴 때 재생 곡 기준으로 다시 받고, 먼저 시작한 요청 결과는
   *    amp-lyrics 가 "catalogId 가 바뀌었다"며 버린다.
   */
  function reloadLyrics() {
    for (const el of document.querySelectorAll(LYRICS_TAG)) {
      const original = el.catalogId;
      const temp = original ? undefined : currentCatalogId;
      if (!original && !temp) continue;
      el.catalogId = temp;
      setTimeout(() => {
        el.catalogId = original;
      }, 0);
    }
  }

  function setPronHangul(value) {
    state.pronHangul = !!value;
    writeBool(KEY_PRON_HANGUL, state.pronHangul);
    reloadLyrics();
    refreshMenus();
    log('pronunciation script:', state.pronHangul ? 'Hangul' : 'romaji');
  }

  // 지금 보고 있는 곡 (메뉴에 '로마자/한글' 전환을 보여줄지 판단)
  document.addEventListener(
    'lyricsReady',
    (e) => {
      const id = e.detail && e.detail.catalogId;
      currentCatalogId = id ? String(id) : null;
      const host = e.target;
      if (host && host.localName === LYRICS_TAG && currentCatalogId) hostCatalog.set(host, currentCatalogId);
      refreshMenus();
      requestAnimationFrame(scan);
    },
    true,
  );

  // ---------------------------------------------------------------------------
  // 4) 가사 표시/가리기 메뉴에 항목 추가
  // ---------------------------------------------------------------------------
  const isLyricsMenu = (el) => el.classList && el.classList.contains(LYRICS_MENU_CLASS);

  function augmentConfig(cfg) {
    if (!cfg || !Array.isArray(cfg.items)) return cfg;
    const items = cfg.items.filter((it) => !it.__amlp);
    // Apple 쪽 항목 순서: [번역, 발음]
    const pronItem = items[1];
    const noPronunciation = !!(pronItem && pronItem.disabled);
    // Apple 은 '발음 보기'(발음이 꺼진 상태) 항목에만 disabled 키를 넣고,
    // '발음 가리기'(켜진 상태) 항목에는 넣지 않는다.
    const pronIsShowItem = !!pronItem && 'disabled' in pronItem;

    items.push({
      __amlp: true,
      label: t(state.big ? 'bigOff' : 'bigOn'),
      icon: state.big ? ICON_NORMAL : ICON_BIG,
      disabled: noPronunciation,
      action: () => {
        const next = !state.big;
        // 발음이 꺼져 있는 상태에서 '크게'를 켜면 발음도 같이 켠다.
        if (next && pronIsShowItem && !pronItem.disabled && !isPronunciationOn()) {
          try {
            pronItem.action();
          } catch (e) {
            warn('failed to turn on pronunciation', e);
          }
        }
        setBig(next);
      },
    });

    // 로마자 발음이 있는 곡이면 한글/로마자 전환 항목
    const info = currentCatalogId && songInfo.get(currentCatalogId);
    if (info && info.hasRomaji) {
      items.push({
        __amlp: true,
        label: t(state.pronHangul ? 'toRomaji' : 'toHangul'),
        icon: ICON_SWAP,
        disabled: noPronunciation,
        action: () => setPronHangul(!state.pronHangul),
      });
    }

    items.push({
      __amlp: true,
      label: t(state.noBlur ? 'blurOn' : 'blurOff'),
      icon: state.noBlur ? ICON_BLUR_ON : ICON_BLUR_OFF,
      action: () => setNoBlur(!state.noBlur),
    });
    return { ...cfg, items };
  }

  function isPronunciationOn() {
    const host = document.querySelector(LYRICS_TAG);
    return !!(host && host.showPronunciation);
  }

  let configDescriptor = null;

  function hookMenuButton() {
    if (!window.customElements) return;
    customElements
      .whenDefined(MENU_BUTTON_TAG)
      .then(() => {
        const Ctor = customElements.get(MENU_BUTTON_TAG);
        let proto = Ctor && Ctor.prototype;
        let desc = null;
        while (proto && !desc) {
          desc = Object.getOwnPropertyDescriptor(proto, 'config');
          proto = Object.getPrototypeOf(proto);
        }
        if (!desc || typeof desc.set !== 'function') {
          warn('config accessor not found on', MENU_BUTTON_TAG);
          return;
        }
        configDescriptor = desc;

        Object.defineProperty(Ctor.prototype, 'config', {
          configurable: true,
          enumerable: desc.enumerable,
          get() {
            return desc.get.call(this);
          },
          set(value) {
            this.__amlpRaw = value;
            if (isLyricsMenu(this)) {
              desc.set.call(this, augmentConfig(value));
              return;
            }
            desc.set.call(this, value);
            // Svelte 는 config 를 class 보다 먼저 넣으므로, class 가 붙은 뒤 한 번 더 확인.
            queueMicrotask(() => {
              if (this.__amlpRaw === value && isLyricsMenu(this)) {
                desc.set.call(this, augmentConfig(value));
              }
            });
          },
        });

        refreshMenus();
        log('lyrics menu hooked');
      })
      .catch((e) => warn('menu hook failed', e));
  }

  function refreshMenus() {
    if (!configDescriptor) return;
    for (const el of document.querySelectorAll(`${MENU_BUTTON_TAG}.${LYRICS_MENU_CLASS}`)) {
      const raw = el.__amlpRaw !== undefined ? el.__amlpRaw : configDescriptor.get.call(el);
      if (raw) el.config = raw; // 래핑된 setter 가 항목을 다시 붙임
    }
  }

  // ---------------------------------------------------------------------------
  // 시작
  // ---------------------------------------------------------------------------
  hookMenuButton();
  hookMusicKit();
  setInterval(() => {
    hookMusicKit(); // MusicKit 인스턴스는 앱이 뜬 뒤에 생기므로 계속 확인 (이미 감쌌으면 무시)
    scan();
    markLoaded(window.MusicKit ? 'musickit' : 'no-musickit');
  }, 1000);
  const onReady = () => {
    document.documentElement.toggleAttribute('data-amlp-big-pronunciation', state.big);
    hookMusicKit();
    scan();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    onReady();
  }

  // 콘솔 디버깅용
  //   amLyricsPlus.setBig(true) / amLyricsPlus.setNoBlur(true) / amLyricsPlus.setPronHangul(false)
  //   amLyricsPlus.stats / amLyricsPlus.songs() / amLyricsPlus.convert('kitto')
  window.amLyricsPlus = {
    version: VERSION,
    get big() {
      return state.big;
    },
    get pronHangul() {
      return state.pronHangul;
    },
    get noBlur() {
      return state.noBlur;
    },
    get currentCatalogId() {
      return currentCatalogId;
    },
    stats,
    songs: () =>
      Object.fromEntries(
        [...songInfo].map(([id, v]) => [id, { hangul: v.hasHangul, romaji: v.hasRomaji }]),
      ),
    setBig,
    setPronHangul,
    setNoBlur,
    reloadLyrics,
    scan,
    convert: (text) => RomajiToHangul.convert(text, { koreanSpacing: true }),
    injectInto: ensureStyle, // 테스트용: 임의의 ShadowRoot/document 에 스타일 주입
  };

  log(`v${VERSION} loaded (big: ${state.big}, noBlur: ${state.noBlur}, pronunciation: ${state.pronHangul ? 'Hangul' : 'romaji'})`);
})();
