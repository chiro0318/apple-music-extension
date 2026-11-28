# Apple Music Lyrics Plus

[Apple Music 웹](https://music.apple.com)의 가사 화면을 보기 좋게 바꿔 주는 Tampermonkey 유저스크립트입니다.
데스크탑 / 모바일 Safari 와 Chrome 에서 쓰는 것을 목표로 합니다.

## 기능

가사 화면의 **가사 메뉴(번역·발음 보기/가리기)** 에 항목이 추가됩니다.

| 메뉴 | 설명 |
|---|---|
| 발음을 크게 / 발음 원래 크기로 | 발음을 위로 올려 원문 크기로 키우고, 원문은 아래로 내려 작게 바꿉니다. |
| 발음을 로마자로 / 발음을 한글로 | 일본어 곡 발음을 한글 ↔ 로마자로 전환합니다. 재생 중인 곡에 바로 반영됩니다. |
| 블러 없애기 / 블러 켜기 | 현재 줄이 아닌 가사에 걸리는 흐림 효과를 끕니다. |

메뉴 없이 항상 적용되는 보정:

- **한글 발음이 없는 곡에 발음 채우기** — Apple 이 한글 발음을 주지 않는 곡도 로마자 발음은 있는 경우가 많습니다.
  로마자를 받아와 한글로 변환해 보여주고, 가사 맨 아래 ✨ "자동으로 생성된 발음" 배지 밑에 "로마자에서 자동 변환됨" 을 표시합니다.
- **발음이 아예 없는 일본어 곡에 발음 만들기** — 한글도 로마자도 없는 곡(예: Official髭男dism 'Pretender')은
  형태소 분석기(MeCab 방식, UniDic 2.1.2 사전)로 가사의 읽기를 구해 로마자·한글 발음을 만듭니다.
  배지 밑에 "형태소 분석으로 자동 생성됨" 을 표시합니다.
  - 사전(약 25MB)은 이런 곡을 처음 열 때 GitHub 에서 한 번 받아 브라우저(IndexedDB)에 저장합니다. 첫 곡은 받는 동안 발음 없이 보이다가 준비되면 다시 그려집니다.
  - 사람이 만든 로마자와 비교하면 줄 단위로 약 92% 가 일치합니다. 문맥에 따라 읽는 법이 달라지는 한자(何, 側 등)나 가수가 정한 특수한 읽기는 틀릴 수 있습니다.
  - 끄려면 콘솔에서 `amLyricsPlus.setAutoPronunciation(false)`.
- **한국어식 띄어쓰기** — 발음 데이터의 띄어쓰기대로 그립니다 (`에가오 데` → `에가오데`, `메디 아` → `메디아`).
  로마자에서 변환한 발음은 조사·어미를 앞 단어에 붙입니다.
- **떨어진 받침 합치기** — Apple 자동 생성 한글 발음의 `잇쓔ㄴ노` 같은 오류를 `잇쓘노` 로 고칩니다.
- **오른쪽으로 쏠리는 가사 바로잡기** — 보컬 ID 가 `voice1` 처럼 표준과 다른 곡을 Apple 이 듀엣(오른쪽 정렬)으로 그리는 문제를 고칩니다.

설정은 브라우저 `localStorage` 에 저장됩니다.

## 설치

1. 브라우저에 [Tampermonkey](https://www.tampermonkey.net/) 를 설치합니다.
   - Chrome: `chrome://extensions` → Tampermonkey → 세부정보 → **사용자 스크립트 허용** 을 켜야 합니다.
2. 아래 주소를 열면 Tampermonkey 설치 화면이 뜹니다. 설치 후에는 GitHub 의 새 버전으로 자동 업데이트됩니다.

   **[apple-music-lyrics-plus.user.js 설치](https://raw.githubusercontent.com/chiro0318/apple-music-extension/main/apple-music-lyrics-plus.user.js)**

   - 수정 중인 로컬 파일로 설치하려면 이 폴더에서 아래를 실행한 뒤 브라우저로 `http://127.0.0.1:8765/apple-music-lyrics-plus.user.js` 를 엽니다.
     ```bash
     python3 -m http.server 8765 --bind 127.0.0.1
     ```
3. [music.apple.com](https://music.apple.com) 에서 곡을 재생하고 가사 화면을 엽니다.

## 개발

```
apple-music-lyrics-plus.user.js   유저스크립트 (배포 파일)
src/romaji-to-hangul.js           로마자 → 한글 변환기 (원본)
src/mecab-lite.js                 형태소 분석기 + 가사 로마자 생성기 (원본)
dict/unidic-lite-2.1.2/           분석기 사전 (gzip 묶음을 base64 조각으로 나눈 것 + manifest.txt.
                                  scripts/build-dict.mjs 로 생성, 라이선스는 dict/LICENSE-unidic.txt)
scripts/build.mjs                 src/ 모듈들을 유저스크립트 안에 복사
scripts/build-dict.mjs            unidic-lite 사전 → 사전 묶음
scripts/test-romaji.mjs           변환기 회귀 테스트 (기대값은 Apple 자동 생성 한글 발음)
scripts/test-mecab-lite.mjs       로마자 생성기 회귀 테스트
```

`src/` 의 모듈을 고친 뒤 빌드해서 유저스크립트에 반영합니다. 유저스크립트 안의 복사본은 직접 고치지 않습니다.

```bash
node scripts/build.mjs
```

```bash
node scripts/test-romaji.mjs
```

```bash
node scripts/test-mecab-lite.mjs
```

사전 묶음은 [unidic-lite](https://pypi.org/project/unidic-lite/) 패키지의 `dicdir` 로 만듭니다.
분석에 쓰는 데이터는 그대로 두고 표시에 필요한 자질(품사, 활용형, 발음형, 가나형)만 남겨 원본(약 260MB)을 25MB 로 줄입니다.
사전을 바꾸면 유저스크립트의 `DICT_FILE` 도 새 파일 이름으로 바꿔야 브라우저에 저장된 예전 사전 대신 새 사전을 받습니다.

```bash
pip download unidic-lite==1.0.8 --no-deps --no-binary :all: -d /tmp/unidic-lite && tar xzf /tmp/unidic-lite/unidic-lite-1.0.8.tar.gz -C /tmp/unidic-lite
```

```bash
node scripts/build-dict.mjs /tmp/unidic-lite/unidic-lite-1.0.8/unidic_lite/dicdir
```

### 디버깅

페이지 콘솔에서 `amLyricsPlus` 로 상태를 보고 설정을 바꿀 수 있습니다.

```js
amLyricsPlus.version
amLyricsPlus.songs()          // 곡별 { hangul, romaji } 발음 보유 여부
amLyricsPlus.stats
amLyricsPlus.setBig(true)
amLyricsPlus.setPronHangul(false)   // 로마자로
amLyricsPlus.setNoBlur(true)
amLyricsPlus.convert('kitto')       // → 킷또
amLyricsPlus.setAutoPronunciation(false)   // 발음 자동 생성 끄기
await amLyricsPlus.romanize('今日は東京へ行く')  // → kyou wa toukyou e iku (사전을 받아 둔 뒤)
```

스크립트가 실행 중이면 `<html data-amlp-loaded="버전 musickit">` 이 붙습니다.
`no-musickit` 이 계속되면 페이지가 아닌 격리된 컨텍스트에서 실행되고 있다는 뜻입니다.

### 동작 원리

- **가사 데이터**: Apple 가사 컴포넌트(`amp-lyrics`)는 `MusicKit.getInstance().api.music()` 으로
  `/v1/catalog/{국가}/songs/{id}/syllable-lyrics?l[script]=ko-Hang` 을 요청합니다.
  이 함수를 감싸서 응답 TTML 을 고칩니다. 한글 발음이 없으면 `l[script]=ko-Latn` 으로 로마자를 받아와 끼워 넣습니다.
  로마자도 없으면 원문 줄을 형태소 분석해 같은 형식의 로마자 TTML 을 만들어 끼워 넣습니다 (단어 타이밍은 원문 그대로).
- **실행 구조**: 스크립트는 두 부분입니다.
  - 로더(파일 맨 아래)는 매니저가 콘텐츠 스크립트 컨텍스트에 넣습니다 (`@inject-into content`, `@sandbox DOM`).
    Safari 의 Userscripts 는 GM API 를 이 컨텍스트에서만 주기 때문입니다.
  - 로더가 본체(`amlpMain`)를 `blob:` 스크립트로 페이지 컨텍스트에 넣습니다. Apple Music 의 CSP 는 인라인 스크립트는 막지만 `blob:` 은 허용합니다.
  - 본체는 페이지에서 MusicKit 과 웹 컴포넌트를 다룹니다. 페이지는 CSP 때문에 외부 주소를 못 받으므로,
    사전이 필요하면 `postMessage` 로 로더에게 부탁하고 로더가 `GM.xmlHttpRequest` 로 받아 넘깁니다 (`@connect raw.githubusercontent.com`).
- **화면**: 가사 줄은 `amp-lyrics-display-time-synced` 의 shadow root 안에 그려지므로 그곳에 스타일을 넣습니다.
- **메뉴**: `amp-contextual-menu-button.lyrics-translation-button` 의 `config.items` 에 항목을 덧붙입니다.
