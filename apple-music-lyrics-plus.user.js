// ==UserScript==
// @name         Apple Music Lyrics Plus
// @namespace    https://music.apple.com/
// @version      0.7.1
// @description  Apple Music 웹 가사를 보기 좋게: '발음을 크게', 블러 없애기, 한글 발음이 없는 곡에 로마자 발음 대체 + 한글 변환, 발음이 아예 없는 일본어 곡은 형태소 분석으로 자동 생성
// @match        https://music.apple.com/*
// @match        https://beta.music.apple.com/*
// @run-at       document-start
// @noframes
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @connect      raw.githubusercontent.com
// @inject-into  content
// @sandbox      DOM
// @homepageURL  https://github.com/chiro0318/apple-music-extension
// @supportURL   https://github.com/chiro0318/apple-music-extension/issues
// @updateURL    https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/apple-music-lyrics-plus.user.js
// @downloadURL  https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/apple-music-lyrics-plus.user.js
// ==/UserScript==

/*
 * Apple Music 웹 가사 DOM 구조 (musickit-components, Stencil 웹 컴포넌트)
 *
 *  amp-lyrics                                (light DOM, Svelte 앱이 생성)
 *   └ #shadow → amp-lyrics-display-time-synced (싱크 가사) | amp-lyrics-display-static (전체 가사)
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
 *   한글도 로마자도 없는 일본어 곡은 형태소 분석기(MecabLite + unidic-lite 사전)로 로마자를 만들어 같은 길로 넣는다.
 *   사전(약 25MB)은 그런 곡을 처음 만났을 때 GitHub 에서 한 번 받아 IndexedDB 에 저장한다.
 *
 *  실행 구조 (두 컨텍스트):
 *   - 로더(맨 아래): 매니저가 콘텐츠 스크립트 컨텍스트에 넣는다 (@inject-into content / @sandbox DOM).
 *     GM.xmlHttpRequest 는 여기서만 쓸 수 있다 (Safari Userscripts 는 페이지 컨텍스트에 GM API 를 주지 않는다).
 *     본체(amlpMain)를 blob: <script> 로 페이지 컨텍스트에 넣고, 본체가 요청하면 사전을 받아 postMessage 로 넘긴다.
 *   - 본체(amlpMain): 페이지 컨텍스트에서 MusicKit / 웹 컴포넌트를 건드린다.
 *     Apple Music 의 CSP 가 페이지의 외부 fetch 를 막지만 script-src 에 blob: 은 허용한다.
 */

/**
 * 본체. 로더가 소스 문자열로 페이지 컨텍스트에 넣으므로 바깥 변수를 쓰면 안 된다 (config 로만 받는다).
 * config: { version, dictFile, dictBase, bridge }
 */
function amlpMain(config) {
  'use strict';

  // 매니저 두 개에 설치돼 있거나 로더가 다시 넣어도 한 번만 실행한다.
  if (window.__amlpMain) return;
  window.__amlpMain = config.version;

  const VERSION = config.version;
  const TAG = '[AM Lyrics+]';
  const PAGE = window;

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
  const KEY_AUTO_PRON = 'amlp:autoPronunciation';
  const KEY_ARCHIVE = 'amlp:archiveLyrics';
  const KEY_PRECISE_TIMING = 'amlp:preciseTiming';

  const state = {
    archive: readBool(KEY_ARCHIVE, true), // 재생·표시한 일본어 곡의 가사 데이터를 저장 (변환 규칙 검토용)
    preciseTiming: readBool(KEY_PRECISE_TIMING, true), // 노래방 가사 타이밍 보정 (반올림 전 재생 위치)
    big: readBool(KEY_BIG, false), // 발음을 크게
    pronHangul: readBool(KEY_PRON_HANGUL, true), // 발음 표기: true = 한글, false = 로마자
    noBlur: readBool(KEY_NO_BLUR, false), // 현재 줄이 아닌 가사의 블러 없애기
    autoPron: readBool(KEY_AUTO_PRON, true), // 발음이 없는 일본어 곡에 발음 자동 생성 (사전 다운로드)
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
  // 형태소 분석기 + 로마자 생성기 (원본: src/mecab-lite.js, scripts/build.mjs 로 동기화)
  // ---------------------------------------------------------------------------
  // ==== BEGIN mecab-lite.js ====
  // 일본어 형태소 분석기 (브라우저용) + 가사 로마자 발음 생성기
  // userscript 에 그대로 복사해서 쓰고(scripts/build.mjs), Node 에서도 테스트할 수 있도록 순수 함수로 유지한다.
  //
  // 분석기는 MeCab 0.996 의 사전 조회·미등록어 처리·비터비 탐색을 그대로 옮긴 것이다 (kotoha 엔진 기반).
  // 사전은 scripts/build-dict.mjs 로 만든 unidic-lite(UniDic 2.1.2) 묶음을 메모리에 올려 쓴다.
  //
  // 로마자는 Apple 의 ja-Latn 표기에 맞춘다: 헵번식, 장음은 쓰인 그대로(you, kyou), 조사 は/へ/を → wa/e/o,
  // 촉음은 뒤 자음을 겹쳐 쓰고(katta, matchi), 모음 앞 ん 은 n' 로 쓴다.
  // 결과는 romaji-to-hangul.js 가 그대로 한글로 바꿀 수 있는 형태다.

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
  // ==== END mecab-lite.js ====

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
    generatedNote: ['형태소 분석으로 자동 생성됨', 'Generated by morphological analysis'],
    blurOff: ['블러 없애기', 'Remove Blur'],
    blurOn: ['블러 켜기', 'Restore Blur'],
    loadingDict: ['형태소 분석기 다운로드 중...', 'Downloading morphological analyzer...'],
    loadingConvert: ['가사 변환 중...', 'Converting lyrics...'],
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

  // ---------------------------------------------------------------------------
  // 싱크 없는 가사(amp-lyrics-display-static)의 발음
  //   Apple 의 전체 가사 화면은 가사 데이터에 발음이 있어도 원문과 번역만 그린다.
  //   데이터(host.lyrics)의 줄 발음을 원문 줄에 data-amlp-pron 으로 달고, 싱크 가사의
  //   줄 단위 발음(.static-supplementary)과 같은 크기·간격으로 원문 아래에 보여 준다.
  //   '발음 보기/가리기'(show-pronunciation)와 '발음을 크게'도 싱크 가사처럼 따른다.
  //   Stencil 이 관리하는 글자 노드는 건드리지 않도록 속성 + 가상 요소로만 그린다.
  //
  //   줄 모양도 싱크 가사 줄(.line)과 같은 CSS 변수를 쓰게 맞춘다. Apple 은 전체 가사에
  //   따로 여백(--lyrics-static-padding-*)·글자(--lyrics-static-font-size/-weight, 줄 간격 15px)를
  //   주는데, 사이드바·전체 화면이 싱크 가사용 변수(--lyrics-line-*)를 화면마다 다르게 주므로
  //   같은 변수를 쓰면 어느 화면에서든 싱크 가사와 같은 크기·여백이 된다.
  //   (이 CSS 는 싱크 가사 컨테이너에도 들어가므로 :host 는 전체 가사로 한정한다.
  //    Apple 스타일은 adoptedStyleSheets 라 같은 우선순위면 Apple 이 이기므로 !important.)
  //
  //   스크롤 영역도 싱크 가사 컨테이너(amp-lyrics-display-time-synced)처럼:
  //   - 시작 여백: 싱크 가사는 첫 줄 앞에 '높이 × offset-ratio'(사이드바 0.15, 전체 화면 0.4) 빈 칸을
  //     둔다. 같은 값을 --amlp-static-top 으로 넣어 첫 줄이 같은 자리에서 시작한다 (updateStaticOffset).
  //   - 세로 스크롤만, 스크롤 막대 없음, 가로 스크롤 없음
  //   - 위아래 흐림(mask)도 싱크 가사와 같은 --lyrics-linear-gradient
  //   - 바깥 .lyrics__lyrics 는 스크롤하지 않는다 (hostCss) → 스크롤 요소는 하나
  // ---------------------------------------------------------------------------
  const PRON_ATTR = 'data-amlp-pron';
  const STATIC_TOP_VAR = '--amlp-static-top';
  // 끝 여백: 싱크 가사는 마지막 줄 뒤에 '높이 - 2 × 시작 여백' 빈 칸을 두어 작사가 정보까지
  // 흐림이 없는 위쪽으로 끌어올릴 수 있다. 같은 값을 준다.
  const STATIC_BOTTOM_VAR = '--amlp-static-bottom';
  const STATIC_CSS = `
:host(amp-lyrics-display-static) {
  padding-top: var(${STATIC_TOP_VAR}, var(--lyrics-static-padding-top, 18px)) !important;
  padding-bottom: var(${STATIC_BOTTOM_VAR}, var(--lyrics-static-padding-bottom, 20px)) !important;
  padding-left: 0 !important;
  padding-right: 0 !important;
  overflow-x: hidden !important;
  overflow-y: auto !important;
  scrollbar-width: none !important;
  mask-image: var(--lyrics-linear-gradient, linear-gradient(180deg, #000 0, rgba(0, 0, 0, 0) 100%)) !important;
  mask-composite: var(--lyrics-mask-composite, initial) !important;
  font-size: var(--lyrics-line-font-size, 22px) !important;
  font-weight: 700 !important;
  line-height: var(--lyrics-line-line-height, 1.1818181818) !important;
}
/* Safari 는 :host(선택자)::-webkit-scrollbar 를 적용하지 않으므로 Apple 싱크 가사와 같은 :host::-webkit-scrollbar 로.
   (싱크 가사 컨테이너는 원래 막대를 숨기므로 같이 들어가도 그대로다) */
:host::-webkit-scrollbar {
  display: none !important;
  width: 0 !important;
  height: 0 !important;
}
/* 작사가·자동 생성 안내: 싱크 가사에서는 마지막 줄(.line) 안에 있어 줄 여백을 받고 내용 폭만큼만
   차지한다 (위 구분선 길이도 그 폭). 전체 가사에서는 컨테이너 바로 아래라 같은 여백·폭을 준다. */
.static-line ~ amp-lyrics-display-footer {
  margin: var(--lyrics-line-margin-top, 30px) var(--lyrics-line-margin-right, 45px)
    var(--lyrics-line-margin-bottom, 0) var(--lyrics-line-margin-left, 20px) !important;
  width: fit-content !important;
}
.static-line {
  margin: var(--lyrics-line-margin-top, 30px) var(--lyrics-line-margin-right, 45px)
    var(--lyrics-line-margin-bottom, 0) var(--lyrics-line-margin-left, 20px);
}
.static-line > .primary-vocalist,
.static-line > .secondary-vocalist {
  margin-bottom: 0 !important;
  /* 한국어 화면은 word-break: keep-all 이 물려 띄어쓰기 없는 일본어 줄이 줄바꿈 없이 넘친다.
     싱크 가사는 단어 묶음 사이에서 줄이 바뀌므로, 원문은 글자 사이에서 바뀌게 한다. */
  word-break: normal !important;
  overflow-wrap: anywhere;
}
/* 발음(한글)은 띄어쓰기에서만 줄을 바꾸고, 너무 긴 낱말만 쪼갠다 */
[${PRON_ATTR}]::before,
[${PRON_ATTR}]::after {
  word-break: keep-all;
  overflow-wrap: anywhere;
}
/* 번역: 싱크 가사의 번역 줄(.secondary)과 같은 크기·간격 */
.static-line > .translation {
  font-size: var(--lyrics-line-secondary-font-size, 13px) !important;
  line-height: var(--lyrics-line-secondary-line-height, 1.2em) !important;
  transform: none !important;
}
.static-line > .translation.translation-shown {
  margin-top: 0.2em !important;
}
:host([show-pronunciation]) [${PRON_ATTR}]::after {
  content: attr(${PRON_ATTR});
  display: block;
  margin-top: 0.2em;
  font-size: var(--lyrics-line-supplementary-font-size, 15px);
  line-height: var(--lyrics-line-supplementary-line-height, 1.2em);
  white-space: pre-wrap;
}
`;
  // 발음을 크게: 싱크 가사처럼 발음을 위로 올리고 원문과 크기를 맞바꾼다
  const STATIC_BIG_CSS = `
:host([show-pronunciation]) [${PRON_ATTR}] {
  font-size: var(--lyrics-line-supplementary-font-size, 15px) !important;
  line-height: var(--lyrics-line-supplementary-line-height, 1.2em) !important;
}
:host([show-pronunciation]) [${PRON_ATTR}]::after {
  content: none;
}
:host([show-pronunciation]) [${PRON_ATTR}]::before {
  content: attr(${PRON_ATTR});
  display: block;
  margin-bottom: 0.15em;
  font-size: var(--lyrics-line-font-size, 22px);
  line-height: var(--lyrics-line-line-height, 1.1818181818);
  white-space: pre-wrap;
}
`;
  const currentCss = () =>
    SPACING_CSS +
    STATIC_CSS +
    (state.big ? BIG_PRONUNCIATION_CSS + STATIC_BIG_CSS : '') +
    (state.noBlur ? NO_BLUR_CSS : '');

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

  /** 가사 데이터 한 줄의 발음 문자열. 원문과 같거나 없으면 ''. (싱크 가사와 같은 띄어쓰기) */
  function linePronunciation(line, content) {
    let s = typeof line.transliterationText === 'string' ? line.transliterationText : '';
    if (!s && Array.isArray(line.transliteration)) {
      s = line.transliteration.map((w) => (w.content || '') + (w.hasTrailingWhitespace ? ' ' : '')).join('');
    }
    s = s.replace(/\s+/g, ' ').trim();
    return s && s.toLowerCase() !== content.trim().toLowerCase() ? s : '';
  }

  /**
   * 싱크 없는 가사의 시작 여백을 싱크 가사의 첫 줄 앞 빈 칸과 같게 한다.
   * 싱크 가사: 빈 칸 높이 = 컨테이너 높이 × amp-lyrics 의 offset-ratio (없으면 Apple 기본 여백을 둔다).
   */
  function updateStaticOffset(root) {
    const st = root.host;
    const lyricsHost = lyricsHostOf(root);
    const ratio = Number(lyricsHost && lyricsHost.offsetRatio);
    const height = st.getBoundingClientRect().height;
    const ok = ratio > 0 && height > 0;
    const set = (name, value) => {
      if (st.style.getPropertyValue(name) === value) return;
      if (value) st.style.setProperty(name, value);
      else st.style.removeProperty(name);
    };
    set(STATIC_TOP_VAR, ok ? `${height * ratio}px` : '');
    set(STATIC_BOTTOM_VAR, ok ? `${Math.max(0, height - 2 * height * ratio)}px` : '');
  }

  /** 싱크 없는 가사의 줄마다 발음을 붙인다. 줄은 원문이 같은 데이터 줄과 순서대로 맞춘다. */
  function updateStaticLyrics(root) {
    if (root.host.localName !== 'amp-lyrics-display-static') return;
    updateStaticOffset(root);
    if (!root.__amlpResize && window.ResizeObserver) {
      root.__amlpResize = new ResizeObserver(() => updateStaticOffset(root));
      root.__amlpResize.observe(root.host);
    }
    const data = root.host.lyrics;
    const lines = data && Array.isArray(data.verses) ? data.verses.flatMap((v) => v.lines || []) : [];
    let next = 0;
    for (const lineEl of root.querySelectorAll('.static-line')) {
      const vocal = lineEl.firstElementChild;
      if (!vocal) continue;
      const text = vocal.textContent;
      let j = next;
      while (j < lines.length && lines[j].content !== text) j++;
      let pron = '';
      if (j < lines.length) {
        pron = linePronunciation(lines[j], text);
        next = j + 1;
      }
      if (pron) {
        if (vocal.getAttribute(PRON_ATTR) !== pron) vocal.setAttribute(PRON_ATTR, pron);
      } else if (vocal.hasAttribute(PRON_ATTR)) {
        vocal.removeAttribute(PRON_ATTR);
      }
    }
  }

  /**
   * 가사 컨테이너 shadow root 의 변화를 지켜보다가 띄어쓰기·발음 표시를 다시 붙인다.
   * 콜백은 Stencil 이 DOM 을 바꾼 직후(그리기 전)에 돌므로 발음이 한 박자 늦게 붙어
   * 화면이 두 번 바뀌는 일이 없다. 속성 변화는 지켜보지 않으므로 스스로 다시 불리지 않는다.
   */
  function observeContainer(root) {
    if (root.__amlpObserver) return;
    root.__amlpObserver = new MutationObserver(() => {
      markLines(root);
      updateStaticLyrics(root);
      updateFooters(root);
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
:host([${CONVERTED_ATTR}="generated"]) .footer__badge::after {
  content: ${JSON.stringify(t('generatedNote'))};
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

  /** 배지 밑에 붙일 안내: 'romaji'(로마자에서 변환) | 'generated'(형태소 분석으로 생성) | null */
  function footerNoteOf(host) {
    if (!host) return null;
    const id = hostCatalog.get(host) || host.catalogId;
    const info = id && songInfo.get(String(id));
    if (!info) return null;
    if (info.served === 'romaji-hangul') return 'romaji';
    if (info.served === 'auto-hangul' || info.served === 'auto-romaji') return 'generated';
    return null;
  }

  function updateFooters(root) {
    const note = footerNoteOf(lyricsHostOf(root));
    for (const footer of root.querySelectorAll(FOOTER_TAG)) {
      if (footer.shadowRoot) ensureStyle(footer.shadowRoot, footerCss());
      const value = note && footer.showPronunciation ? note : null;
      if (footer.getAttribute(CONVERTED_ATTR) === value) continue;
      if (value) footer.setAttribute(CONVERTED_ATTR, value);
      else footer.removeAttribute(CONVERTED_ATTR);
    }
  }

  // ---------------------------------------------------------------------------
  // 발음 생성 중 안내
  //   amp-lyrics 는 가사 요청(api.music)이 끝날 때까지 <p class="lyrics__loading"> 에
  //   '가사 불러오는 중...' 을 보여 준다. 발음을 만들어야 하는 곡은 요청을 그 작업이 끝날 때까지
  //   붙잡아 두므로(enhanceLyrics), 그동안 문구만 지금 하는 일로 바꿔 보여 준다.
  //   Stencil 이 다시 그려도 지워지지 않도록 글자는 건드리지 않고 host 속성 + CSS 로 덮는다.
  // ---------------------------------------------------------------------------
  const LOADING_ATTR = 'data-amlp-loading';
  /** amp-lyrics 자체 shadow root 에 넣는 CSS: 발음 생성 중 문구 + 전체 가사 바깥 스크롤 막기 */
  const hostCss = () => `
.lyrics__lyrics:has(> amp-lyrics-display-static) {
  overflow: hidden !important;
}
:host([${LOADING_ATTR}]) .lyrics__loading {
  font-size: 0 !important;
}
:host([${LOADING_ATTR}]) .lyrics__loading::after {
  font-size: 12px;
}
:host([${LOADING_ATTR}="dict"]) .lyrics__loading::after {
  content: ${JSON.stringify(t('loadingDict'))};
}
:host([${LOADING_ATTR}="convert"]) .lyrics__loading::after {
  content: ${JSON.stringify(t('loadingConvert'))};
}
`;
  let lyricsJobs = 0; // 발음을 만드느라 붙잡고 있는 가사 요청 수
  /** 사전 상태: 'check'(저장된 사전 확인 중) | 'download'(받는 중) | null */
  let dictPhase = null;

  function updateLoading() {
    // 저장된 사전을 확인하는 짧은 동안은 Apple 문구를 그대로 둔다 (문구가 두 번 바뀌지 않도록)
    const status = !lyricsJobs || dictPhase === 'check' ? null : dictPhase === 'download' ? 'dict' : 'convert';
    for (const host of document.querySelectorAll(LYRICS_TAG)) {
      if (host.shadowRoot) ensureStyle(host.shadowRoot, hostCss());
      if (status) {
        if (host.getAttribute(LOADING_ATTR) !== status) host.setAttribute(LOADING_ATTR, status);
      } else if (host.hasAttribute(LOADING_ATTR)) {
        host.removeAttribute(LOADING_ATTR);
      }
    }
  }

  /** 바뀐 문구가 화면에 그려질 틈을 준다 (숨은 탭은 rAF 가 멈추므로 시간 제한도 둔다). */
  const nextPaint = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 100);
      requestAnimationFrame(() => setTimeout(resolve, 0));
    });

  // 가사 컨테이너가 만들어지는 즉시 주입 (페이지 컨텍스트에서 실행될 때)
  try {
    const origAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = origAttachShadow.call(this, init);
      if (this.localName === LYRICS_TAG) {
        try {
          ensureStyle(root, hostCss());
        } catch (e) {
          warn('style inject failed', e);
        }
      } else if (LINE_CONTAINER_TAGS.has(this.localName)) {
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
        updateStaticLyrics(sr);
        updateFooters(sr);
      }
      walk(sr);
    }
  }

  function scan() {
    for (const host of document.querySelectorAll(LYRICS_TAG)) {
      if (!host.shadowRoot) continue;
      ensureStyle(host.shadowRoot, hostCss());
      walk(host.shadowRoot);
    }
    if (lyricsJobs) updateLoading(); // 기다리는 동안 새로 생긴 가사 창에도 문구를 붙인다
  }

  // 설정 함수는 값이 그대로면 아무것도 하지 않는다 (다시 그리기 / 가사 다시 받기를 두 번 하지 않도록).
  function setNoBlur(value) {
    if (!!value === state.noBlur) return;
    state.noBlur = !!value;
    writeBool(KEY_NO_BLUR, state.noBlur);
    scan();
    refreshMenus();
    log('no blur:', state.noBlur);
  }

  function setBig(value) {
    if (!!value === state.big) return;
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
   * catalogId → { hasHangul, hasRomaji, latnTtml, autoTtml, served }
   *   hasHangul: Apple 한글 발음 있음 / hasRomaji: Apple 로마자 발음 있음 (undefined = 아직 모름)
   *   latnTtml: 로마자 TTML 캐시 (null = 없음)
   *   autoTtml: 형태소 분석으로 만든 로마자 TTML 캐시 (null = 만들 수 없음, undefined = 아직 안 만듦)
   *   served: 마지막으로 보여준 발음 'apple' | 'romaji' | 'romaji-hangul' | 'auto-romaji' | 'auto-hangul' | 'none'
   */
  const songInfo = new Map();
  let currentCatalogId = null;
  const stats = { lyricsRequests: 0, romajiFallbacks: 0, noPronunciation: 0, autoGenerated: 0 };

  const parseXml = (s) => {
    const doc = new DOMParser().parseFromString(s, 'application/xml');
    return doc.getElementsByTagName('parsererror').length ? null : doc;
  };
  const firstTransliteration = (doc) => doc.getElementsByTagName('transliteration')[0] || null;

  // Apple 발음이 없는 TTML 은 본문에 줄 키가 없을 수 있다. 두 문서를 따로
  // 파싱해도 같은 키를 부여하고, 이미 있는 키(뒷줄의 키 포함)는 보존한다.
  function ensureLyricLineKeys(doc) {
    const body = doc.getElementsByTagNameNS(TTML_NS, 'body')[0];
    const lines = body ? [...body.getElementsByTagNameNS(TTML_NS, 'p')] : [];
    const used = new Set(lines.map((p) => p.getAttributeNS(ITUNES_NS, 'key')).filter(Boolean));
    let next = 1;
    for (const p of lines) {
      if (p.getAttributeNS(ITUNES_NS, 'key')) continue;
      while (used.has('L' + next)) next++;
      p.setAttributeNS(ITUNES_NS, 'itunes:key', 'L' + next++);
    }
    return lines;
  }

  function lineTextByKey(doc) {
    const map = new Map();
    for (const p of doc.getElementsByTagName('p')) {
      const key = p.getAttributeNS(ITUNES_NS, 'key');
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

  /**
   * 원본 TTML 에 로마자 TTML 의 transliterations 를 이식한 문자열을 돌려준다.
   * generated: 형태소 분석으로 만든 로마자 (로마자 그대로 보여줄 때도 자동 생성 표시를 단다)
   */
  function buildTtml(originalTtml, latnTtml, toHangul, generated = false) {
    const doc = parseXml(originalTtml);
    const latnDoc = parseXml(latnTtml);
    if (!doc || !latnDoc) return null;
    const srcList = latnDoc.getElementsByTagName('transliterations')[0];
    if (!srcList || !firstTransliteration(latnDoc)) return null;

    const imported = doc.importNode(srcList, true);
    const tl = firstTransliteration(imported);
    if (generated) ensureLyricLineKeys(doc);
    if (toHangul) convertTransliteration(tl, lineTextByKey(doc));
    tl.setAttribute(SOURCE_ATTR, (generated ? 'auto-' : '') + (toHangul ? 'romaji-hangul' : 'romaji'));
    // 한글로 바꾼 건 기계 변환이므로 자동 생성 표시 (Apple 이 ✨ 배지를 띄운다).
    // Apple 로마자를 그대로 보여줄 때는 Apple 원래 값을 유지한다.
    if (toHangul || generated) tl.setAttribute('automaticallyCreated', 'true');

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

  // ---------------------------------------------------------------------------
  // 발음 자동 생성 (한글도 로마자도 없는 일본어 곡)
  // ---------------------------------------------------------------------------
  const DICT_FILE = config.dictFile;
  const DICT_DB = 'amlp';
  const DICT_STORE = 'files';
  const DICT_RETRY_MS = 10 * 60 * 1000; // 받기에 실패하면 이 시간 동안 다시 시도하지 않는다
  const TTML_NS = 'http://www.w3.org/ns/ttml';
  const ITUNES_NS = 'http://music.apple.com/lyric-ttml-internal';
  const TTM_NS = 'http://www.w3.org/ns/ttml#metadata';

  let tokenizer = null; // 준비가 끝난 분석기
  let tokenizerLoading = null;
  let tokenizerFailedAt = 0;

  function idbRequest(mode, fn) {
    return idbRun(DICT_DB, DICT_STORE, mode, fn);
  }

  /** IndexedDB 저장소 하나에 한 번 접근한다 (저장소가 없으면 만든다). */
  function idbRun(dbName, storeName, mode, fn) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(dbName, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(storeName);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(storeName, mode);
        const req = fn(tx.objectStore(storeName));
        tx.oncomplete = () => {
          db.close();
          resolve(req.result);
        };
        tx.onerror = tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  }

  /**
   * 사전 파일(gzip)을 로더에게 받아 온다.
   * 페이지 컨텍스트는 Apple CSP 때문에 외부 주소를 못 받으므로, GM.xmlHttpRequest 를 쓸 수 있는
   * 로더(콘텐츠 스크립트)에 postMessage 로 부탁한다. 로더가 바로 'ack' 를 보내지 않으면 없다고 본다.
   */
  function downloadDict() {
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2);
      let ackTimer = setTimeout(() => finish(new Error('dictionary loader not available')), 5000);
      let doneTimer = null;
      function finish(error, data) {
        clearTimeout(ackTimer);
        clearTimeout(doneTimer);
        window.removeEventListener('message', onMessage);
        if (error) reject(error);
        else resolve(data);
      }
      function onMessage(e) {
        const m = e.data;
        if (!m || m.amlp !== config.bridge || m.id !== id) return;
        if (m.type === 'ack') {
          clearTimeout(ackTimer);
          ackTimer = null;
          doneTimer = setTimeout(() => finish(new Error('dictionary download timeout')), 10 * 60 * 1000);
        } else if (m.type === 'response') {
          if (m.error) finish(new Error(m.error));
          else if (m.data instanceof ArrayBuffer) finish(null, m.data);
          else if (m.data && m.data.buffer instanceof ArrayBuffer) finish(null, m.data.buffer);
          else finish(new Error('dictionary loader sent no data'));
        }
      }
      window.addEventListener('message', onMessage);
      window.postMessage({ amlp: config.bridge, type: 'request', id }, location.origin);
    });
  }

  async function gunzip(buffer) {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }

  /** 분석기를 준비한다 (IndexedDB 에 저장된 사전, 없으면 받아서 저장). */
  function loadTokenizer() {
    if (tokenizer) return Promise.resolve(tokenizer);
    if (tokenizerLoading) return tokenizerLoading;
    if (Date.now() - tokenizerFailedAt < DICT_RETRY_MS) return Promise.reject(new Error('dictionary unavailable'));
    const phase = (value) => {
      dictPhase = value;
      updateLoading();
    };
    tokenizerLoading = (async () => {
      const started = performance.now();
      phase('check');
      let gz = await idbRequest('readonly', (s) => s.get(DICT_FILE)).catch(() => undefined);
      const cached = !!gz;
      if (!gz) {
        log(`downloading dictionary ${DICT_FILE}`);
        phase('download');
        gz = await downloadDict();
        await idbRequest('readwrite', (s) => {
          s.clear(); // 예전 버전 사전은 지운다
          return s.put(gz, DICT_FILE);
        }).catch((e) => warn('dictionary cache failed', e));
      }
      // 사전 풀기는 화면을 잠깐 멈추므로 '가사 변환 중...' 이 먼저 그려지게 한다
      phase(null);
      if (lyricsJobs) await nextPaint();
      tokenizer = new MecabLite.Tokenizer(MecabLite.parseBundle(await gunzip(gz)));
      log(`dictionary ready (${cached ? 'cached' : 'downloaded'}, ${Math.round(performance.now() - started)}ms)`);
      return tokenizer;
    })()
      .catch((e) => {
        tokenizerFailedAt = Date.now();
        warn('dictionary load failed', e);
        throw e;
      })
      .finally(() => {
        tokenizerLoading = null;
        phase(null);
      });
    return tokenizerLoading;
  }

  const KANA_RE = /[ぁ-ゖァ-ヺ]/;
  const isBackground = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentNode) {
      if ((e.getAttributeNS(TTM_NS, 'role') || e.getAttribute('ttm:role') || '').startsWith('x-bg')) return true;
    }
    return false;
  };

  /**
   * 원본 TTML 의 가사로 로마자 transliteration TTML 을 만든다. 일본어로 보이지 않으면 null.
   * 줄(<p>)마다 단어 span 구조와 타이밍을 그대로 복사하고 글자만 로마자로 바꾼다.
   * 단어가 새로 시작하는 span 사이에는 공백을 넣는다 (Apple 로마자처럼: shizumu you ni tokete).
   */
  function generateTransliteration(ttml, tk) {
    const doc = parseXml(ttml);
    if (!doc) return null;
    const lang = (doc.documentElement.getAttribute('xml:lang') || '').toLowerCase();
    const body = doc.getElementsByTagNameNS(TTML_NS, 'body')[0];
    // 가나가 없으면 일본어 가사가 아니다 (한자만 있는 중국어 가사를 일본어로 읽지 않도록).
    if (!body || !KANA_RE.test(body.textContent || '')) return null;
    if (lang && !lang.startsWith('ja')) log(`lyrics language is ${lang}, but kana found; generating anyway`);

    const out = parseXml(
      `<tt xmlns="${TTML_NS}"><head><metadata><iTunesMetadata xmlns="${ITUNES_NS}">` +
        '<transliterations><transliteration xml:lang="ja-Latn"/></transliterations></iTunesMetadata></metadata></head></tt>',
    );
    const tl = firstTransliteration(out);
    let readable = false;
    for (const p of ensureLyricLineKeys(doc)) {
      const key = p.getAttributeNS(ITUNES_NS, 'key');
      const text = out.createElementNS(ITUNES_NS, 'text');
      text.setAttribute('for', key);
      for (const child of [...p.childNodes]) text.appendChild(out.importNode(child, true));
      // 본 보컬 / 배경 보컬을 따로 분석한다 (배경 보컬은 따로 부르는 구절이다).
      const groups = { main: [], bg: [] };
      const walker = out.createTreeWalker(text, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) groups[isBackground(n.parentNode) ? 'bg' : 'main'].push(n);
      for (const nodes of Object.values(groups)) {
        if (!nodes.length) continue;
        const r = MecabLite.romanizeLine(tk, nodes.map((n) => n.nodeValue));
        readable = readable || r.readable;
        nodes.forEach((n, i) => {
          n.nodeValue = r.pieces[i];
          // span 사이에 공백이 없던 자리라도 단어가 새로 시작하면 띄운다
          const span = n.parentNode;
          if (
            r.breaks[i] &&
            /\S/.test(r.pieces[i]) &&
            span !== text &&
            span.firstChild === n &&
            span.previousSibling &&
            span.previousSibling.nodeType === 1
          ) {
            span.parentNode.insertBefore(out.createTextNode(' '), span);
          }
        });
      }
      tl.appendChild(text);
    }
    return readable ? new XMLSerializer().serializeToString(out) : null;
  }

  /**
   * 곡의 자동 생성 로마자 TTML. 분석기가 아직 없으면 준비(사전 받기)가 끝날 때까지 기다린다.
   * 그동안 가사 요청이 끝나지 않으므로 Apple 은 로딩 화면을 계속 보여 주고,
   * 원문 가사를 먼저 그렸다가 다시 불러오는 일이 없다. 사전을 쓸 수 없으면 null (원문만 보여 준다).
   */
  async function autoTransliteration(catalogId, ttml) {
    if (!state.autoPron || !KANA_RE.test(ttml)) return null;
    const cached = () => {
      const info = songInfo.get(catalogId);
      return info && info.autoSource === ttml;
    };
    if (cached()) return songInfo.get(catalogId).autoTtml;
    lyricsJobs += 1;
    updateLoading();
    try {
      let tk;
      try {
        tk = await loadTokenizer();
      } catch {
        return null;
      }
      if (cached()) return songInfo.get(catalogId).autoTtml; // 기다리는 동안 다른 요청이 만들어 뒀다
      await nextPaint(); // 분석은 화면을 잠깐 멈추므로 '가사 변환 중...' 이 먼저 그려지게 한다
      let generated = null;
      try {
        const started = performance.now();
        generated = generateTransliteration(ttml, tk);
        if (generated) log(`song ${catalogId}: pronunciation generated (${Math.round(performance.now() - started)}ms)`);
      } catch (e) {
        warn('pronunciation generation failed', e);
      }
      songInfo.set(catalogId, { ...(songInfo.get(catalogId) || {}), autoSource: ttml, autoTtml: generated });
      return generated;
    } finally {
      lyricsJobs -= 1;
      updateLoading();
    }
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
    if (!latn && !hasHangul) {
      // 한글도 로마자도 없다 → 일본어 가사면 형태소 분석으로 로마자를 만든다.
      const generated = await autoTransliteration(catalogId, ttml);
      const out = generated && buildTtml(ttml, generated, state.pronHangul, true);
      if (!out) {
        stats.noPronunciation += 1;
        served('none');
        return res;
      }
      songInfo.set(catalogId, { ...(songInfo.get(catalogId) || {}), hasRomaji: true });
      served(state.pronHangul ? 'auto-hangul' : 'auto-romaji');
      stats.autoGenerated += 1;
      log(`song ${catalogId}: pronunciation → generated ${state.pronHangul ? 'Hangul' : 'romaji'}`);
      refreshMenus();
      return withTtml(res, key, out);
    }
    if (!latn) {
      served('apple');
      return res; // 로마자가 없으면 Apple 한글 그대로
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

  /**
   * 진행 중인 가사 요청 (요청 키 → Promise).
   * reloadLyrics 는 catalogId 를 바꿨다 되돌리므로 amp-lyrics 가 같은 곡 가사를 두 번 요청하고
   * 앞의 결과는 버린다. 발음을 만드는 동안 두 요청이 각각 받고 변환하지 않도록 하나로 합친다.
   */
  const lyricsInflight = new Map();

  // ---------------------------------------------------------------------------
  // 가사 데이터 자동 저장 (변환 규칙 검토용)
  //   재생한 곡(nowPlayingItemDidChange)과 가사를 연 곡의 가사 데이터를 IndexedDB 'amlp-archive' 에
  //   곡마다 한 번 저장한다. 일본어(가나가 있는) 가사만. 우리가 고치기 전 Apple 원본을 그대로 둔다:
  //     ttml      : 한글 표기 요청(l[script]=ko-Hang) 응답. Apple 한글 발음이 있으면 들어 있다 (정답 비교용)
  //     latnTtml  : 로마자 요청(ko-Latn) 응답. Apple 로마자 발음 (한글 변환 입력)
  //   변환 결과는 저장하지 않는다 (규칙이 바뀌면 저장한 원본으로 다시 돌려 보면 된다).
  //   콘솔: amLyricsPlus.exportLyrics() → JSON 파일로 내려받기, archivedCount(), setArchive(false)
  // ---------------------------------------------------------------------------
  const ARCHIVE_DB = 'amlp-archive';
  const ARCHIVE_STORE = 'songs';
  const ARCHIVE_DELAY_MS = 3000; // 재생 직후 Apple 의 가사 요청과 겹치지 않도록
  const archiveDb = (mode, fn) => idbRun(ARCHIVE_DB, ARCHIVE_STORE, mode, fn);
  let rawMusic = null; // 감싸기 전 api.music (저장용 요청은 보강 없이 Apple 원본을 받는다)
  let lyricsParams = null; // Apple 이 마지막으로 보낸 한글 표기 가사 요청 파라미터
  const archiveDone = new Set(); // 이번 접속에서 확인을 마친 곡
  const archiveJobs = new Map();

  const ttmlOfResponse = (res) => {
    const a = res && res.data && res.data.data && res.data.data[0] && res.data.data[0].attributes;
    const t = a && (a.ttmlLocalizations || a.ttml);
    return typeof t === 'string' && t ? t : null;
  };

  /** 재생 곡(MediaItem)의 catalog id. 보관함 곡은 playParams.catalogId 에 있다. */
  function catalogIdOf(item) {
    if (!item) return null;
    const pp = item.playParams || (item.attributes && item.attributes.playParams) || {};
    const id = pp.catalogId || item.catalogId || item.id;
    return id && /^\d+$/.test(String(id)) ? String(id) : null;
  }

  const normText = (s) => (s || '').replace(/\s+/g, ' ').trim();

  /** TTML 의 첫 transliteration 을 줄 키 → 발음 문자열로. */
  function translitLines(ttml) {
    const map = new Map();
    const doc = ttml && parseXml(ttml);
    const tl = doc && firstTransliteration(doc);
    if (!tl) return map;
    for (const el of tl.getElementsByTagName('text')) map.set(el.getAttribute('for'), normText(el.textContent));
    return map;
  }

  /** TTML 에서 <transliterations> 부분만 (우리 결과는 원문 TTML 에 이것만 바꿔 넣으므로 저장은 이것만). */
  function translitXml(ttml) {
    const doc = ttml && parseXml(ttml);
    const el = doc && doc.getElementsByTagName('transliterations')[0];
    return el ? new XMLSerializer().serializeToString(el) : null;
  }

  /**
   * 저장한 Apple 원본으로 우리 처리 결과를 시나리오마다 모두 만든다 (화면에 보여 주는 길과 같은 함수).
   *   appleHangulFixed : Apple 한글에서 떨어진 받침을 합친 것 (fixStrayJamo, 바뀐 곳이 있을 때만)
   *   romajiToHangul   : Apple 로마자 → 한글 변환 (Apple 로마자가 있을 때)
   *   generatedRomaji  : 형태소 분석으로 만든 로마자 (Apple 발음이 있어도 비교용으로 만든다)
   *   generatedHangul  : 형태소 분석 로마자 → 한글 변환
   *   lines            : 줄마다 원문과 위 결과를 나란히 (검토용 표)
   *   displayed        : 지금 설정에서 실제로 화면에 보이는 시나리오
   */
  async function processArchive(ttml, latnTtml) {
    const errors = {};
    const attempt = (name, fn) => {
      try {
        return fn();
      } catch (e) {
        errors[name] = String((e && e.message) || e);
        return null;
      }
    };
    const agents = attempt('normalizeAgents', () => normalizeAgents(ttml)) || ttml;
    const base = attempt('fixStrayJamo', () => fixStrayJamo(agents)) || agents; // 화면 보강이 시작하는 TTML
    const results = {};
    results.romajiToHangul = latnTtml ? attempt('romajiToHangul', () => buildTtml(base, latnTtml, true)) : null;
    let tk = null;
    if (state.autoPron) {
      tk = await loadTokenizer().catch((e) => {
        errors.tokenizer = String((e && e.message) || e);
        return null;
      });
    } else {
      errors.tokenizer = 'auto pronunciation is off';
    }
    results.generatedRomaji = tk ? attempt('generatedRomaji', () => generateTransliteration(base, tk)) : null;
    results.generatedHangul = results.generatedRomaji
      ? attempt('generatedHangul', () => buildTtml(base, results.generatedRomaji, true, true))
      : null;

    const cols = {
      appleHangul: translitLines(ttml),
      appleHangulFixed: base !== agents ? translitLines(base) : new Map(),
      appleRomaji: translitLines(latnTtml),
      romajiToHangul: translitLines(results.romajiToHangul),
      generatedRomaji: translitLines(results.generatedRomaji),
      generatedHangul: translitLines(results.generatedHangul),
    };
    const doc = parseXml(base);
    const lines = doc
      ? ensureLyricLineKeys(doc).map((p) => {
          const key = p.getAttributeNS(ITUNES_NS, 'key');
          const row = { key, text: normText(p.textContent) };
          for (const [name, map] of Object.entries(cols)) if (map.has(key)) row[name] = map.get(key);
          return row;
        })
      : [];

    // enhanceLyrics 와 같은 순서로 고른다
    const hasHangul = cols.appleHangul.size > 0;
    const apple = base !== agents ? 'appleHangulFixed' : 'appleHangul';
    let displayed;
    if (hasHangul && state.pronHangul) displayed = apple;
    else if (latnTtml) displayed = state.pronHangul ? 'romajiToHangul' : 'appleRomaji';
    else if (hasHangul) displayed = apple;
    else if (results.generatedRomaji) displayed = state.pronHangul ? 'generatedHangul' : 'generatedRomaji';
    else displayed = 'none';

    return {
      processedAt: new Date().toISOString(),
      scriptVersion: VERSION,
      settings: { pronHangul: state.pronHangul, autoPron: state.autoPron },
      displayed,
      outputs: {
        appleHangulFixed: base !== agents ? translitXml(base) : null,
        romajiToHangul: translitXml(results.romajiToHangul),
        generatedRomaji: translitXml(results.generatedRomaji),
        generatedHangul: translitXml(results.generatedHangul),
      },
      lines,
      errors: Object.keys(errors).length ? errors : null,
    };
  }

  /**
   * 곡 하나의 가사 데이터를 저장한다. hangTtml 이 있으면 (방금 받은 Apple 응답) 다시 받지 않는다.
   * 이미 저장한 곡은 스크립트 버전이 바뀌었을 때만 저장한 원본으로 결과를 다시 만든다 (force 면 항상).
   */
  function archiveSong(catalogId, hangTtml, { force = false } = {}) {
    if (!state.archive || !rawMusic || !catalogId || !/^\d+$/.test(catalogId)) return null;
    if (archiveDone.has(catalogId) && !force) return null;
    if (archiveJobs.has(catalogId)) return archiveJobs.get(catalogId);
    const job = (async () => {
      const existing = await archiveDb('readonly', (s) => s.get(catalogId)).catch(() => undefined);
      if (existing) {
        if (existing.scriptVersion === VERSION && !force) return false;
        const updated = { ...existing, ...(await processArchive(existing.ttml, existing.latnTtml)) };
        await archiveDb('readwrite', (s) => s.put(updated, catalogId));
        log(`archived lyrics of ${catalogId} reprocessed with v${VERSION}`);
        return true;
      }
      const params = lyricsParams || { 'l[lyrics]': 'ko', 'l[script]': 'ko-Hang', extend: 'ttmlLocalizations' };
      const path = `/v1/catalog/{{storefrontId}}/songs/${catalogId}/syllable-lyrics`;
      const get = (p, q) => rawMusic(p, q).catch(() => null);
      const ttml = hangTtml || ttmlOfResponse(await get(path, params));
      if (!ttml || !KANA_RE.test(ttml)) return false; // 가사가 없거나 일본어가 아니다
      const lang = String(params['l[script]'] || 'ko-Hang').split('-')[0];
      const latnTtml = ttmlOfResponse(await get(path, { ...params, 'l[script]': `${lang}-Latn` }));
      const songRes = await get(`/v1/catalog/{{storefrontId}}/songs/${catalogId}`, {});
      const song = (songRes && songRes.data && songRes.data.data && songRes.data.data[0] && songRes.data.data[0].attributes) || {};
      const doc = parseXml(ttml);
      const latnDoc = latnTtml && parseXml(latnTtml);
      const hasAppleRomaji = !!(latnDoc && firstTransliteration(latnDoc));
      const record = {
        catalogId,
        savedAt: new Date().toISOString(),
        title: song.name || null,
        artist: song.artistName || null,
        album: song.albumName || null,
        lyricsLang: (doc && doc.documentElement.getAttribute('xml:lang')) || null,
        timing: (doc && doc.documentElement.getAttribute('itunes:timing')) || null,
        hasAppleHangul: !!(doc && firstTransliteration(doc)),
        hasAppleRomaji,
        ttml,
        latnTtml: hasAppleRomaji ? latnTtml : null, // 로마자가 없으면 원문과 같은 TTML 이라 두지 않는다
      };
      Object.assign(record, await processArchive(ttml, record.latnTtml));
      await archiveDb('readwrite', (s) => s.put(record, catalogId));
      log(`archived lyrics of ${catalogId} (${record.title || '?'}; Hangul ${record.hasAppleHangul}, romaji ${record.hasAppleRomaji}, shown ${record.displayed})`);
      return true;
    })()
      .catch((e) => {
        warn('lyrics archive failed', e);
        return false;
      })
      .finally(() => {
        archiveJobs.delete(catalogId);
        archiveDone.add(catalogId);
      });
    archiveJobs.set(catalogId, job);
    return job;
  }

  /** 재생 곡이 바뀌면 그 곡을 저장한다 (가사 창을 열지 않아도). */
  function hookArchive(mk) {
    if (mk.__amlpArchiveHooked || !PAGE.MusicKit.Events) return;
    mk.__amlpArchiveHooked = true;
    mk.addEventListener(PAGE.MusicKit.Events.nowPlayingItemDidChange, (e) => {
      const id = catalogIdOf(e && e.item);
      if (id) setTimeout(() => archiveSong(id), ARCHIVE_DELAY_MS);
    });
  }

  async function exportLyrics() {
    const songs = await archiveDb('readonly', (s) => s.getAll());
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('');
    const json = JSON.stringify({ format: 1, exportedAt: new Date().toISOString(), scriptVersion: VERSION, songs });
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `amlp-lyrics-${date}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    log(`exported ${songs.length} song(s)`);
    return songs.length;
  }

  function setArchive(value) {
    state.archive = !!value;
    writeBool(KEY_ARCHIVE, state.archive);
    log('lyrics archive:', state.archive);
  }

  function wrapApi(api) {
    if (!api || api.__amlpWrapped || typeof api.music !== 'function') return;
    const orig = api.music;
    if (!rawMusic) rawMusic = (p, q) => orig.call(api, p, q);
    const enhanced = async function (path, params, ...rest) {
      let res = await orig.call(this, path, params, ...rest);
      try {
        const m = path.match(LYRICS_PATH_RE);
        const hangRequest = params && typeof params['l[script]'] === 'string' && /-Hang$/.test(params['l[script]']);
        if (hangRequest) {
          // 고치기 전 Apple 원본 응답으로 저장한다
          lyricsParams = { ...params };
          archiveSong(decodeURIComponent(m[1]), ttmlOfResponse(res));
        }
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
    api.music = function (path, params, ...rest) {
      if (typeof path !== 'string' || !LYRICS_PATH_RE.test(path)) return orig.call(this, path, params, ...rest);
      let key = null;
      try {
        key = JSON.stringify([path, params || null, rest]);
      } catch {
        /* 직렬화할 수 없는 인자면 합치지 않는다 */
      }
      if (key && lyricsInflight.has(key)) return lyricsInflight.get(key);
      const pending = enhanced.call(this, path, params, ...rest);
      if (key) {
        lyricsInflight.set(key, pending);
        const done = () => lyricsInflight.delete(key);
        pending.then(done, done);
      }
      return pending;
    };
    api.__amlpWrapped = true;
    log('MusicKit api hooked');
  }

  function hookMusicKit() {
    try {
      const mk = PAGE.MusicKit && PAGE.MusicKit.getInstance && PAGE.MusicKit.getInstance();
      if (!mk || !mk.api) return;
      wrapApi(mk.api);
      if (mk.api.v3) wrapApi(mk.api.v3);
      hookArchive(mk);
      hookPreciseTiming(mk);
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

  /**
   * amp-lyrics 가 이전 곡의 전체 가사를 계속 보여 주는 문제 고치기.
   *   Apple 의 renderInnerComponent 는 불러온 TTML(fetchedTtml)이 남아 있고 전체 가사로 볼 곡이면
   *   loadingState 와 상관없이 그 가사를 그린다. 그래서 싱크 없는 곡에서 곡이 바뀌면
   *   로딩 화면 없이 이전 가사가 남고, 다음 곡의 가사 데이터가 비었거나 catalog id 가 없으면
   *   fetchedTtml 이 지워지지 않아 이전 가사가 계속 머문다.
   *   → 불러오는 중(loadingState 2)이거나 가사 데이터가 없으면 fetchedTtml 을 없는 셈 치고 그린다.
   *     (곡이 바뀌는 사이 '재생 곡 없음' 순간에는 Apple 이 loadingState 1 로 이전 가사를 그대로 둔다.
   *      이때 fetchedTtml 을 감추면 발음 옵션 없이 그리는 경로로 빠져 원문만 번쩍이므로 그대로 둔다.)
   *   컴포넌트 클래스는 Stencil 이 불러오는 모듈과 같은 주소로 import 해서 얻는다
   *   (모듈은 주소마다 한 번만 실행되므로 이미 쓰이는 클래스와 같다).
   */
  const LOADING_STATE = 2;

  // ---------------------------------------------------------------------------
  // 노래방(단어 싱크) 가사 타이밍 보정
  //   Apple 웹의 지연 원인 (코드로 확인):
  //   1) 앱에 들어 있는 MusicKit 이 재생 위치를 정수 초로 반올림한다 (calculateTime = Math.round).
  //      가사가 받는 playbackTimeDidChange 의 시간도 반올림 값이라 줄이 최대 ±0.5초 어긋나게 바뀐다.
  //   2) 그 이벤트는 audio 의 timeupdate 라 약 250ms 마다 온다.
  //   3) 줄이 '현재 줄'이 되는 순간 그 줄의 단어 애니메이션을 0초부터 시작한다 (늦게 알아챈 만큼 밀린다).
  //   보정:
  //   - 재생 위치는 반올림 전 값(플레이어의 _currentTime = audio.currentTime - 오프셋)을 쓴다.
  //   - 시간 이벤트마다 그 값으로 덮어쓰고, 다음 줄 시작 시각에 타이머로 한 번 더 넣어 제때 줄을 바꾼다.
  //   - 줄이 현재 줄이 되면 단어 애니메이션을 실제 재생 위치로 옮긴다 (Apple TimeGroup 의 time()).
  //   반올림 전 값을 못 읽으면 아무것도 바꾸지 않는다 (Apple 동작 그대로).
  //   콘솔: amLyricsPlus.setPreciseTiming(false) 로 끌 수 있다.
  // ---------------------------------------------------------------------------
  const liveLyrics = new Set(); // 그려진 amp-lyrics 컴포넌트 인스턴스
  const lineBeginsCache = new WeakMap();
  const SWITCH_LOOKAHEAD_MS = 600; // 이보다 먼 줄 전환은 다음 시간 이벤트(≤250ms)에서 다시 잡는다
  // Apple 가사 컨테이너는 '재생 위치 + 250ms' 로 현재 줄을 고른다 (줄이 시작 250ms 전에 미리 커진다).
  // 줄 전환 타이머도 그 시각에 맞추고, 단어 애니메이션만 실제 첫 단어 시작에 맞춘다.
  const APPLE_LINE_LEAD_MS = 250;

  /** 반올림하지 않은 재생 위치(초). 재생 중이 아니거나 읽을 수 없으면 null. */
  function preciseTime() {
    const mk = PAGE.MusicKit && PAGE.MusicKit.getInstance && PAGE.MusicKit.getInstance();
    if (!mk || !mk.isPlaying) return null;
    let t;
    try {
      const player = mk.services && mk.services.mediaItemPlayback && mk.services.mediaItemPlayback._currentPlayer;
      t = player && player._currentTime;
    } catch {
      return null;
    }
    if (typeof t !== 'number' || !isFinite(t) || t < 0) return null;
    // 다른 시계를 잘못 읽은 것이면 쓰지 않는다 (반올림 값과 1초 넘게 다르면)
    const rounded = mk.currentPlaybackTime;
    if (typeof rounded === 'number' && Math.abs(rounded - t) > 1) return null;
    return t;
  }

  /** 가사 데이터의 줄 시작 시각(ms) 목록, 오름차순 */
  function lineBegins(data) {
    if (!data || !Array.isArray(data.verses)) return null;
    let list = lineBeginsCache.get(data);
    if (!list) {
      const all = data.verses.flatMap((v) => (v.lines || []).map((l) => l.begin));
      list = [...new Set(all.filter((b) => typeof b === 'number' && b > 0))].sort((a, b) => a - b);
      lineBeginsCache.set(data, list);
    }
    return list;
  }

  /** amp-lyrics 인스턴스에 정확한 재생 위치를 넣고, 다음 줄 시작에 맞춰 한 번 더 넣도록 예약한다. */
  function syncLyricsTime(inst) {
    clearTimeout(inst.__amlpLineTimer);
    if (!state.preciseTiming || inst.isStaticLyrics) return;
    const t = preciseTime();
    if (t === null) return;
    inst.currentPlaybackTime = t; // 상태 값이라 다시 그리기가 예약된다 (Apple 핸들러와 같은 방식)
    const begins = lineBegins(inst.lyrics && inst.lyrics.data);
    if (!begins) return;
    const now = t * 1000 + APPLE_LINE_LEAD_MS; // Apple 이 줄을 고르는 시각
    const next = begins.find((b) => b > now);
    if (next === undefined || next - now > SWITCH_LOOKAHEAD_MS) return;
    inst.__amlpLineTimer = setTimeout(() => syncLyricsTime(inst), next - now + 1);
  }

  /** 시간·재생 상태 이벤트마다 떠 있는 가사 전부에 정확한 시간을 넣는다. */
  function syncAllLyricsTime() {
    for (const inst of liveLyrics) {
      let el = null;
      try {
        el = inst.el;
      } catch {
        /* 사라진 인스턴스 */
      }
      if (!el || !el.isConnected) {
        clearTimeout(inst.__amlpLineTimer);
        liveLyrics.delete(inst);
        continue;
      }
      syncLyricsTime(inst);
    }
  }

  function hookPreciseTiming(mk) {
    if (mk.__amlpTimingHooked || !PAGE.MusicKit.Events) return;
    mk.__amlpTimingHooked = true;
    mk.addEventListener(PAGE.MusicKit.Events.playbackTimeDidChange, syncAllLyricsTime);
    mk.addEventListener(PAGE.MusicKit.Events.playbackStateDidChange, syncAllLyricsTime);
  }

  /**
   * 현재 줄이 된 가사 줄의 단어 애니메이션을 실제 재생 위치에 맞춘다.
   *   Apple 애니메이션은 현재 줄이 되는 순간 0초(= 첫 단어 시작)부터 돈다.
   *   - 늦게 현재 줄이 됐으면 지난 시간만큼 앞으로 옮긴다.
   *   - 미리(줄 전환 앞당김 250ms) 현재 줄이 됐으면 0초에 멈춰 두었다가 첫 단어 시작에 출발시킨다.
   */
  function seekLineAnimations(line, from) {
    const t = preciseTime();
    if (t === null) return;
    const words = line.words;
    const base = words && words[0] && words[0].begin; // Apple 이 data-delay 를 재는 기준 (첫 단어 시작)
    if (typeof base !== 'number') return;
    const elapsed = t - base / 1000;
    const end = typeof line.end === 'number' && line.end > base ? line.end : base;
    if (elapsed > (end - base) / 1000 + 1 || elapsed < -1) return; // 엉뚱한 시계면 건드리지 않는다
    for (const anim of (line.lyricsAnimations || []).slice(from)) {
      const tl = anim && anim.tl;
      if (!tl || typeof tl.time !== 'function') continue;
      try {
        if (elapsed >= 0.01) {
          tl.time(elapsed);
        } else if (elapsed <= -0.01 && typeof tl.pause === 'function' && typeof tl.play === 'function') {
          tl.pause(0);
          setTimeout(() => {
            // 그 사이 줄이 바뀌었으면 (애니메이션이 정리됐으면) 다시 돌리지 않는다
            if (!line.isCurrent || !(line.lyricsAnimations || []).includes(anim)) return;
            try {
              const now = preciseTime();
              tl.play(now === null ? 0 : Math.max(0, now - base / 1000));
            } catch {
              /* 그 사이 줄이 바뀌어 애니메이션이 없어졌다 */
            }
          }, -elapsed * 1000);
        }
      } catch (e) {
        warn('lyrics animation seek failed', e);
      }
    }
  }

  function setPreciseTiming(value) {
    state.preciseTiming = !!value;
    writeBool(KEY_PRECISE_TIMING, state.preciseTiming);
    if (!state.preciseTiming) for (const inst of liveLyrics) clearTimeout(inst.__amlpLineTimer);
    log('precise lyrics timing:', state.preciseTiming);
  }

  /** musickit-components 의 컴포넌트 모듈을 Stencil 로더와 같은 주소로 불러와 클래스를 찾는다. */
  async function importComponent(esmSrc, loaderText, tag, test) {
    const re = new RegExp(`\\["(p-[0-9a-f]+)",\\[\\[\\d+,"${tag}",`);
    const m = re.exec(loaderText);
    if (!m) throw new Error(`${tag} bundle not found`);
    const mod = await import(new URL(`./${m[1]}.entry.js`, esmSrc).href);
    const Cmp = Object.values(mod).find((c) => c && c.prototype && test(c.prototype));
    if (!Cmp) throw new Error(`${tag} component not found`);
    return Cmp.prototype;
  }

  let lyricsComponentPatch = null;
  function patchLyricsComponent() {
    if (lyricsComponentPatch) return lyricsComponentPatch;
    lyricsComponentPatch = (async () => {
      const esm = document.querySelector('script[src*="musickit-components.esm.js"]');
      if (!esm) throw new Error('musickit-components loader not found');
      const text = await (await fetch(esm.src)).text();
      const proto = await importComponent(
        esm.src,
        text,
        'amp-lyrics',
        (p) => typeof p.renderInnerComponent === 'function' && typeof p.loadSongLyrics === 'function',
      );
      // 가사 줄 컴포넌트 (단어 애니메이션) — 못 찾아도 나머지 고침은 한다
      const lineProto = await importComponent(
        esm.src,
        text,
        'amp-lyrics-display-synced-line',
        (p) => typeof p.manageAnimations === 'function',
      ).catch((e) => {
        warn('synced line component not found', e);
        return null;
      });
      if (lineProto && lineProto.__amlpPatched !== VERSION) {
        const origManage = lineProto.__amlpOrigManage || lineProto.manageAnimations;
        lineProto.__amlpOrigManage = origManage;
        // Stencil 은 isCurrent 감시 함수를 이름으로 부르므로 이미 있는 줄에도 적용된다
        lineProto.manageAnimations = function (isCurrent) {
          const before = Array.isArray(this.lyricsAnimations) ? this.lyricsAnimations.length : 0;
          const result = origManage.apply(this, arguments);
          if (state.preciseTiming && isCurrent && this.isCurrent) seekLineAnimations(this, before);
          return result;
        };
        lineProto.__amlpPatched = VERSION;
      }
      if (proto.__amlpPatched === VERSION) return;
      // 원래 함수를 남겨 두어 다른 버전이 다시 감싸도 겹치지 않게 한다
      const orig = proto.__amlpOrigRender || proto.renderInnerComponent;
      proto.__amlpOrigRender = orig;
      // 시간 이벤트 처리: Apple 이 반올림 시간을 넣은 뒤 바로 정확한 시간으로 덮는다
      const origTime = proto.__amlpOrigTime || proto.onPlaybackTimeChange;
      proto.__amlpOrigTime = origTime;
      proto.onPlaybackTimeChange = function () {
        const result = origTime.apply(this, arguments);
        liveLyrics.add(this);
        syncLyricsTime(this);
        return result;
      };
      proto.renderInnerComponent = function () {
        liveLyrics.add(this); // 패치 전에 만들어진 가사도 시간 보정 대상에 넣는다
        const stale = this.loadingState === LOADING_STATE || this.lyrics === undefined;
        if (!stale || this.ttml || this.fetchedTtml === undefined) return orig.call(this);
        const saved = this.fetchedTtml;
        this.fetchedTtml = undefined; // 상태 값이 아니라 다시 그리기를 부르지 않는다
        try {
          return orig.call(this);
        } finally {
          this.fetchedTtml = saved;
        }
      };
      proto.__amlpPatched = VERSION;
      log(`amp-lyrics patched (render, timing${lineProto ? ', word animation' : ''})`);
    })().catch((e) => {
      warn('amp-lyrics patch failed', e);
      // 로더가 아직 없었을 수 있으니 몇 번만 다시 해 본다
      if (++lyricsComponentPatchFailures < 5) {
        setTimeout(() => {
          lyricsComponentPatch = null;
        }, 10000);
      }
    });
    return lyricsComponentPatch;
  }
  let lyricsComponentPatchFailures = 0;

  function setPronHangul(value) {
    if (!!value === state.pronHangul) return;
    state.pronHangul = !!value;
    writeBool(KEY_PRON_HANGUL, state.pronHangul);
    scan();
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
    // amp-lyrics 가 등록된 뒤에 컴포넌트를 고친다 (실패했으면 잠시 뒤 다시)
    if (!lyricsComponentPatch && window.customElements && customElements.get(LYRICS_TAG)) patchLyricsComponent();
    scan();
    markLoaded(PAGE.MusicKit ? 'musickit' : 'no-musickit');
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
  //   amLyricsPlus.setAutoPronunciation(false) / amLyricsPlus.romanize('今日は東京へ行く')
  //   저장한 가사: amLyricsPlus.exportLyrics() (JSON 내려받기) / archivedCount() / archive('곡 id') / setArchive(false)
  function setAutoPronunciation(value) {
    state.autoPron = !!value;
    writeBool(KEY_AUTO_PRON, state.autoPron);
    scan();
    log('auto pronunciation:', state.autoPron);
  }

  PAGE.amLyricsPlus = {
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
    get autoPronunciation() {
      return state.autoPron;
    },
    get currentCatalogId() {
      return currentCatalogId;
    },
    stats,
    songs: () =>
      Object.fromEntries(
        [...songInfo].map(([id, v]) => [id, { hangul: v.hasHangul, romaji: v.hasRomaji, served: v.served }]),
      ),
    setBig,
    setPronHangul,
    setNoBlur,
    setAutoPronunciation,
    reloadLyrics,
    scan,
    convert: (text) => RomajiToHangul.convert(text, { koreanSpacing: true }),
    // 형태소 분석으로 한 줄을 로마자로 (사전을 받아 둔 뒤에 동작)
    romanize: async (text) => MecabLite.romanizeLine(await loadTokenizer(), [text]).pieces[0],
    injectInto: ensureStyle, // 테스트용: 임의의 ShadowRoot/document 에 스타일 주입
    // 가사 데이터 저장 (변환 규칙 검토용)
    get archiveEnabled() {
      return state.archive;
    },
    setArchive,
    exportLyrics,
    // 노래방 가사 타이밍 보정
    get preciseTiming() {
      return state.preciseTiming;
    },
    setPreciseTiming,
    preciseTime,
    archivedCount: () => archiveDb('readonly', (s) => s.count()),
    archive: (catalogId) => archiveSong(String(catalogId), null, { force: true }) || Promise.resolve(false),
    // 저장한 곡 전부를 지금 버전의 규칙으로 다시 변환 (규칙을 고친 뒤 비교할 때)
    reprocessArchive: async () => {
      const ids = await archiveDb('readonly', (s) => s.getAllKeys());
      let n = 0;
      for (const id of ids) if (await archiveSong(String(id), null, { force: true })) n++;
      return n;
    },
  };

  log(`v${VERSION} loaded (big: ${state.big}, noBlur: ${state.noBlur}, pronunciation: ${state.pronHangul ? 'Hangul' : 'romaji'})`);
}

// -----------------------------------------------------------------------------
// 로더 (매니저가 넣은 컨텍스트에서 실행: 보통 콘텐츠 스크립트)
// -----------------------------------------------------------------------------
(() => {
  'use strict';

  if (window !== window.top) return;

  // iOS Safari's native link preview retries a failed Apple Music metadata lookup
  // by navigating the live tab. Omit only its media identifier in this document.
  const ios = /iPad|iPhone|iPod/.test(navigator.platform) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) {
    const selector = 'meta[property="apple:content_id"],meta[name="apple:content_id"]';
    const observeHead = () => {
      if (!document.head) return false;
      const clearMediaIdentifier = () => {
        for (const tag of document.head.querySelectorAll(selector)) {
          if (tag.getAttribute('property') === 'apple:content_id') tag.removeAttribute('property');
          if (tag.getAttribute('name') === 'apple:content_id') tag.removeAttribute('name');
        }
      };
      new MutationObserver(clearMediaIdentifier).observe(document.head, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['name', 'property'],
      });
      clearMediaIdentifier();
      return true;
    };
    if (!observeHead()) {
      const observer = new MutationObserver(() => { if (observeHead()) observer.disconnect(); });
      observer.observe(document, { childList: true, subtree: true });
    }
  }

  const DICT_FILE = 'unidic-lite-2.1.2.amld.gz';
  const CONFIG = {
    version: '0.7.1',
    dictFile: DICT_FILE,
    // manifest.txt(JSON) + base64 조각들 (scripts/build-dict.mjs 가 만든다)
    dictBase: 'https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/dict/unidic-lite-2.1.2/',
    bridge: 'amlp-dict',
  };
  const TAG = '[AM Lyrics+ loader]';

  // 1) 사전 제공: 본체가 postMessage 로 부탁하면 GM.xmlHttpRequest 로 받아 넘긴다.
  //    받을 주소는 고정이다 (페이지가 보낸 주소를 받지 않는다).
  //    매니저마다 바이너리 응답 지원이 달라서(Stay 구버전은 arraybuffer 를 빈 객체로 준다)
  //    사전은 base64 텍스트 조각으로 받아 여기서 바이트로 되돌리고, 크기와 체크섬을 확인한다.
  /* eslint-disable no-undef */
  const gmXhr =
    (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function' && GM.xmlHttpRequest) ||
    (typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null);
  /* eslint-enable no-undef */

  // 텍스트로 받는다. 매니저가 JSON 을 미리 객체로 풀어 주는 경우도 받아들인다.
  // 매니저가 콜백을 끝내 부르지 않는 경우가 있어(Stay) 시간 제한을 따로 둔다.
  const GET_TIMEOUT_MS = 3 * 60 * 1000;
  const getText = (url) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no response ${url}`)), GET_TIMEOUT_MS + 5000);
      const ok = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
      const fail = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      try {
        gmXhr({
          method: 'GET',
          url,
          responseType: 'text',
          timeout: GET_TIMEOUT_MS,
          onload: (r) => {
            try {
              let body = typeof r.response === 'string' ? r.response : r.responseText;
              if (typeof body !== 'string' && r.response && typeof r.response === 'object') body = r.response;
              if (r.status === 200 && body != null) ok(body);
              else fail(new Error(`HTTP ${r.status} ${url}`));
            } catch (e) {
              fail(e);
            }
          },
          onerror: () => fail(new Error(`network error ${url}`)),
          ontimeout: () => fail(new Error(`timeout ${url}`)),
        });
      } catch (e) {
        fail(e);
      }
    });

  const adler32 = (bytes) => {
    let a = 1;
    let b = 0;
    for (let i = 0; i < bytes.length; i++) {
      a = (a + bytes[i]) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  };

  async function downloadDict(progress) {
    progress('manifest');
    const raw = await getText(`${CONFIG.dictBase}manifest.txt`);
    const manifest = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (manifest.format !== 1 || manifest.file !== CONFIG.dictFile) throw new Error('dictionary manifest mismatch');
    const out = new Uint8Array(manifest.size);
    let offset = 0;
    for (const [i, part] of manifest.parts.entries()) {
      progress(`part ${i + 1}/${manifest.parts.length}`);
      const text = await getText(CONFIG.dictBase + part.name);
      if (typeof text !== 'string') throw new Error(`dictionary part ${part.name} is not text`);
      const bin = atob(text.trim());
      if (bin.length !== part.size || offset + bin.length > out.length) throw new Error(`dictionary part ${part.name} broken`);
      for (let i = 0; i < bin.length; i++) out[offset + i] = bin.charCodeAt(i);
      offset += bin.length;
    }
    if (offset !== manifest.size || adler32(out) !== manifest.adler32) throw new Error('dictionary checksum mismatch');
    return out.buffer;
  }

  if (gmXhr) {
    let pending = null; // 동시에 여러 번 부탁해도 한 번만 받는다
    window.addEventListener('message', (e) => {
      const m = e.data;
      if (!m || m.amlp !== CONFIG.bridge || m.type !== 'request' || typeof m.id !== 'string') return;
      const reply = (msg) => window.postMessage({ amlp: CONFIG.bridge, id: m.id, ...msg }, location.origin);
      reply({ type: 'ack' });
      if (!pending) {
        // 진행 상황은 본체가 무시하지만, 문제를 찾을 때 페이지에서 볼 수 있다.
        pending = downloadDict((step) => reply({ type: 'progress', step })).finally(() => {
          pending = null;
        });
      }
      pending.then(
        (data) => reply({ type: 'response', data }),
        (err) => reply({ type: 'response', error: String((err && err.message) || err) }),
      );
    });
  } else {
    console.warn(TAG, 'GM.xmlHttpRequest unavailable; pronunciation generation will not work');
  }

  // 2) 본체를 페이지 컨텍스트에 넣는다. Apple CSP 는 인라인 스크립트는 막지만 blob: 은 허용한다.
  //    넣지 못하면(이미 페이지 컨텍스트에서 실행 중인 매니저 등) 여기서 바로 실행한다.
  const source = `(${amlpMain.toString()})(${JSON.stringify(CONFIG)});\n//# sourceURL=amlp-main.js`;
  const runHere = (why) => {
    console.warn(TAG, `running in the current context (${why})`);
    amlpMain(CONFIG);
  };
  const inject = () => {
    const parent = document.head || document.documentElement;
    if (!parent) return false;
    let url;
    try {
      url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    } catch (e) {
      runHere(`blob failed: ${e}`);
      return true;
    }
    const script = document.createElement('script');
    script.src = url;
    script.onload = () => {
      URL.revokeObjectURL(url);
      script.remove();
    };
    script.onerror = () => {
      URL.revokeObjectURL(url);
      script.remove();
      runHere('blob script blocked');
    };
    parent.appendChild(script);
    return true;
  };
  if (!inject()) {
    // document-start 직후라 아직 <html> 이 없으면 생길 때 넣는다.
    const mo = new MutationObserver(() => {
      if (inject()) mo.disconnect();
    });
    mo.observe(document, { childList: true, subtree: true });
  }
})();
