# 0.5.0 마이그레이션 가이드

> **0.4.x → 0.5.0.** 코어가 쓰는 패키지를 줄이고 로거와 화면 엔진을 직접 구현했습니다. 대부분의 프로젝트는 고칠 것이 없지만 **1번은 확인하세요.** 지금 쓰는 `nodemon`, `webpack.config.js`, `jest.config.ts` 도 그대로 동작합니다.

## 1. 확인할 것: 코어를 따라 설치되던 패키지

`body-parser`, `cookie-parser`, `cors`, `dotenv`, `ejs`, `module-alias`, `winston`, `winston-daily-rotate-file` 을 더는 함께 설치하지 않습니다. 앱 코드가 이 가운데 하나를 import 하는데 `package.json` 에 적지 않았다면 직접 설치하세요.

```bash
npm install dotenv
```

`prisma.config.ts` 첫 줄의 `import 'dotenv/config'` 는 지워도 됩니다. `kusto db` 가 `.env` 를 직접 읽습니다. 남겨 둔다면 `dotenv` 가 `package.json` 에 있어야 합니다.

`body-parser` 는 설치하는 대신 `express.json()`, `express.urlencoded()` 로 바꿔도 됩니다. 같은 파서입니다.

`cookie-parser`, `cors`, `ejs` 는 코어에 같은 기능이 있습니다. 설치하는 대신 import 를 바꿔도 됩니다.

```typescript
import { cookieParser, cors, ejs } from '@core/index';
```

`.env` 의 문법, `_moduleAliases`, `defaultGlobalMiddleware()` 의 옵션은 바뀌지 않았습니다. `package.json` 의 `_moduleDirectories`(`module-alias` 의 다른 기능)는 이제 읽지 않습니다.

### 화면(`res.render`)을 쓴다면

내장 엔진은 EJS 3 이 아니라 **EJS 7** 과 같습니다. 태그 문법은 그대로이고 다음 셋이 바뀝니다.

- `res.render('page', { delimiter: '?' })` 처럼 데이터에 섞은 옵션은 무시합니다. `app.set('view options', { delimiter: '?' })` 를 쓰세요. 요청 데이터가 옵션이 되는 것을 막습니다.
- `locals` 가 `Object.prototype` 을 물려받지 않습니다. `locals.hasOwnProperty('user')` 나 `hasOwnProperty('user')` 를 쓴 화면은 오류가 나니 `'user' in locals` 로 바꾸세요. 한꺼번에 되돌리려면 `app.set('view options', { unsafePrototypeLocals: true })` 를 씁니다.
- 브라우저용 함수를 만드는 `client` 옵션이 없습니다.

EJS 3 을 계속 쓰려면 `ejs@3` 을 설치하고 확장의 `onInit` 에서 `app.engine('ejs', require('ejs').renderFile)` 로 바꿉니다.

### 쿠키 서명

`cookieParser(secret)` 의 비밀값 목록에 빈 문자열이나 문자열이 아닌 값이 있으면 이제 시작할 때 오류가 납니다. 빈 비밀값으로 만든 서명은 누구나 만들 수 있습니다.

### 로그

로거를 직접 구현했습니다. `log` 의 사용법, 출력 형식, `LOG_*` 환경변수, 로그 파일의 이름은 그대로이고 다음이 바뀝니다.

- `process.exit()` 직전에 남긴 로그도 파일에 남습니다. 전에는 사라질 수 있었습니다.
- 처리하지 않은 예외가 두 번째 났을 때 로거의 오류로 프로세스가 끝나던 문제가 없어졌습니다. 이제 문서대로 계속 돕니다.
- `log.warn`, `log.info` 처럼 없는 메서드는 타입 오류가 됩니다. 전에도 실행하면 오류였습니다. `log.Warn`, `log.Info` 를 쓰세요.
- `LOG_MAX_FILES` 를 넘긴 로그는 이름의 날짜로 판단해 지웁니다. 전에는 `logs/.*-audit.json` 에 기록된 파일만 지웠으므로, **기록이 끊겨 남아 있던 옛 로그가 처음 실행할 때 지워집니다.** 보관해야 한다면 먼저 옮기거나 `LOG_MAX_FILES=0` 으로 끄세요. `.*-audit.json` 파일은 이제 쓰지 않으니 지워도 됩니다.
- `LOG_MAX_SIZE` 와 `LOG_MAX_FILES` 를 읽을 수 없으면 알리고 기본값(`20m`, `30d`)을 씁니다. `LOG_MAX_SIZE=1000000` 처럼 단위가 없으면 바이트입니다. `0` 은 제한 없음입니다.
- winston 의 트랜스포트는 `log.add(new MyTransport())` 로 계속 쓸 수 있습니다. 이때 `winston-transport` 나 `winston` 은 직접 설치하세요. 로거의 `query`, `stream`, `profile`, `startTimer`, `configure`, `clear` 와 `exceptions.unhandle()`, `rejections.unhandle()` 은 없습니다. 테스트를 정리할 때처럼 예외 기록을 멈추려면 `log.close()` 를 부릅니다. 시간은 `logger.startTimer(label)` 로 잽니다.
- 새 환경변수 `LOG_OUTPUTS` 로 로그를 남길 곳을 고릅니다. 정하지 않으면 지금처럼 콘솔과 파일입니다. 외부로 보내는 방법은 [로그](./20-logging.md)에 있습니다.

## 2. 선택: nodemon 대신 `kusto dev`

`package.json` 의 스크립트를 바꾸고 `nodemon.json`, `nodemon.serve.json` 과 `nodemon` 을 지웁니다.

```json
"dev": "kusto dev",
"dev:serve": "kusto dev --serve"
```

```bash
npm uninstall nodemon
```

`overrides` 의 `nodemon` 항목도 지웁니다. 감시하는 파일과 다시 켜는 순서는 템플릿의 `nodemon.json` 과 같습니다. `nodemon.json` 을 직접 고쳐 쓰고 있다면 nodemon 을 계속 쓰세요. `kusto dev` 에는 감시 대상을 바꾸는 옵션이 없습니다.

## 3. 선택: 빌드 설정의 패키지

새 프로젝트의 [`webpack.config.js`](https://github.com/taxi-tabby/express.js-kusto/blob/main/webpack.config.js) 는 `copy-webpack-plugin`, `webpack-node-externals`, `dotenv` 를 쓰지 않습니다. 고친 적이 없다면 파일을 통째로 바꾸고 세 패키지를 지울 수 있습니다. `dist` 에 복사된 Prisma 클라이언트를 더는 압축하지 않는 것만 다릅니다.

## 4. 선택: 설치할 때 나오는 glob 경고

`npm warn deprecated glob@7...` 은 jest 29 가 데려오는 패키지입니다. 서버에는 들어가지 않습니다. 없애려면 다음 순서로 합니다.

1. `npm install -D jest@30 @types/jest@30`
2. `package.json` 의 `overrides` 에 추가하고 `npm install`

   ```json
   "@jest/reporters": { "glob": "^15.0.14" },
   "jest-config": { "glob": "^15.0.14" },
   "jest-runtime": { "glob": "^15.0.14" },
   "test-exclude": { "glob": "^15.0.14", "minimatch": "^11.0.25" }
   ```

   `"jest": { "glob": ... }` 로 줄여 쓰지 마세요. npm 10 과 11 이 다르게 풀어, 한쪽에서 만든 `package-lock.json` 을 다른 쪽의 `npm ci` 가 거부합니다.

3. `jest.config.ts` 를 `jest.config.js` 로 바꿉니다. jest 30 은 새 Node 에서 `.ts` 설정을 ESM 으로 읽어 `__dirname` 이 없습니다.

`npm ls glob` 이 `invalid: "^15.0.14"` 로 실패하면 `node_modules` 가 `package.json` 보다 오래된 것입니다. `npm install` 을 다시 실행하면 됩니다.

## 5. zip 업데이터 삭제

`src/core` 를 GitHub 의 zip 으로 갱신하던 업데이터를 지웠습니다. npm 으로 설치한 프로젝트에는 처음부터 들어 있지 않았으므로 바뀌는 것이 없습니다. `src/core` 가 있는 프로젝트는 [npm 패키지로 옮기세요](./17-migration-npm-package.md).

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.4.0 마이그레이션](./18-migration-0.4.0.md)
**▶️ 다음**: [📝 로그](./20-logging.md)
