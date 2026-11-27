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
scripts/build.mjs                 변환기를 유저스크립트 안에 복사
scripts/test-romaji.mjs           변환기 회귀 테스트 (기대값은 Apple 자동 생성 한글 발음)
```

변환기는 `src/romaji-to-hangul.js` 를 고친 뒤 빌드해서 유저스크립트에 반영합니다. 유저스크립트 안의 복사본은 직접 고치지 않습니다.

```bash
node scripts/build.mjs
```

```bash
node scripts/test-romaji.mjs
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
```

스크립트가 실행 중이면 `<html data-amlp-loaded="버전 musickit">` 이 붙습니다.
`no-musickit` 이 계속되면 페이지가 아닌 격리된 컨텍스트에서 실행되고 있다는 뜻입니다.

### 동작 원리

- **가사 데이터**: Apple 가사 컴포넌트(`amp-lyrics`)는 `MusicKit.getInstance().api.music()` 으로
  `/v1/catalog/{국가}/songs/{id}/syllable-lyrics?l[script]=ko-Hang` 을 요청합니다.
  이 함수를 감싸서 응답 TTML 을 고칩니다. 한글 발음이 없으면 `l[script]=ko-Latn` 으로 로마자를 받아와 끼워 넣습니다.
- **화면**: 가사 줄은 `amp-lyrics-display-time-synced` 의 shadow root 안에 그려지므로 그곳에 스타일을 넣습니다.
- **메뉴**: `amp-contextual-menu-button.lyrics-translation-button` 의 `config.items` 에 항목을 덧붙입니다.
