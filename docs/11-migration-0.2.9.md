# 0.2.9 마이그레이션 가이드

> **0.2.8 → 0.2.9.** Express 4 → 5 업그레이드와 소비 프로젝트의 코어 패치 승격이 함께 들어간 릴리스입니다. **깨지는 변경이 여러 개**이므로 아래 순서대로 이행하세요.

## 권장 이행 순서

1. **의존성 올리기** — `kusto update` 는 `package.json` 을 덮어쓰지 않습니다([8. 의존성](#8-의존성-직접-올려야-합니다)).
2. **`kusto update`** 로 `src/core/` 갱신.
3. **부팅해 보기** — `BOOT REFUSED` 목록에 나온 라우트 파일을 모두 고칩니다([5](#5-라우트-파일-실패는-부팅-거부)).
4. **`WITH()` 파일 점검** — `build()` 오류가 나는 파일을 고칩니다([2](#2-with-는-라우트-단위로-바뀌었습니다)).
5. **`TRUSTED_CLIENT_IP_HEADER` / `TRUST_PROXY`** 설정([3](#3-클라이언트-ip-기본-불신)).
6. **와일드카드 핸들러** 점검(`req.params` 가 배열, [1](#1-express-5)).

---

## 1. Express 5

- **경로 문법**: path-to-regexp v8. Express 4 문법인 `'/:id?'`, `'*'`, `'(re)'` 는 **거부**됩니다(아래 5번처럼 부팅이 거부됩니다). 선택 세그먼트는 `'/{:id}'`, 와일드카드는 `'/*name'` 로 씁니다.
- **폴더 문법**: `[param]` → `:param`, `[^param]` → `:param`, **`..[^param]` → `*param`**.
  - 와일드카드는 **1개 이상의 세그먼트**에 매칭합니다(0 세그먼트는 더 이상 매칭하지 않음).
  - `req.params.param` 은 **`string[]`** 입니다(`*_VALIDATED` 의 params 스키마도 배열로 검증).
- `NOTFOUND` 는 내부적으로 `/{*notFound}`, 슬러그 `'*'` 는 `/*wildcard` 로 등록됩니다.
  - **0.2.8 의 `GET_SLUG([..., '*'], h)` 핸들러가 `req.params[0]`(문자열)을 읽고 있었다면 `req.params.wildcard`(**`string[]`**, 세그먼트 배열)로 고쳐야 합니다.** `req.params[0]` 은 이제 `undefined` 입니다. 예전 문자열이 필요하면 `req.params.wildcard.join('/')` 로 만드세요.
- **`req.body`**: 본문이 없으면 `undefined` 입니다(`{}` 아님). `*_VALIDATED` 는 본문 없음을 빈 본문으로 검증해 422 를 냅니다. 핸들러에서 `req.body.x` 로 바로 접근하던 코드는 `req.body?.x` 로 고치세요.
- **`req.query`**: 읽기 전용 getter 입니다. 미들웨어에서 `req.query = ...` 로 대입하면 안 됩니다. 쿼리 파서는 `extended`(중첩 `filter[a][b]`)를 유지합니다.
- body-parser 2, `res.status()` 는 400–599 정수가 아니면 던집니다(전역 에러 핸들러는 그런 status 를 가진 오류를 **500** 으로 답합니다).
- OpenAPI 변환기가 `*name` / `{*name}` / `:name*` / `:name(re)` 를 `{name}` 으로 바꿉니다.

라우터 추가 기능(비파괴):

| 기능 | 설명 |
|------|------|
| `options.path` | 동사·`*_VALIDATED` 의 마지막 인자 `{ path: '/:id/manifest' }`(기본 `/`). `*_SLUG*` 에 주면 던집니다. |
| `HEAD(handler)` | Express 의 GET 기반 HEAD 응답을 덮어씁니다. **같은 경로의 GET 보다 먼저** 등록하세요. |
| `mergeParams: true` | 부모 폴더 파라미터(`[parentId]`)가 하위 핸들러의 `req.params` 에 보입니다. |
| multipart 파일명 | UTF-8 로 해석해 비 ASCII 파일명이 보존됩니다. |
| `*_FILE` `limits` | multer limits 전체를 객체 또는 `(req) => limits` 로 지정(요청 시점 해석). 기존 `fileSize` 도 유지. 한도 초과는 `LIMIT_FILE_SIZE` → **413**, 그 밖의 `LIMIT_*` → **400**(고정 문장). |

## 2. `WITH()` 는 라우트 단위로 바뀌었습니다

**0.2.8**: `WITH('auth')` 가 파일 전체(이후 등록되는 모든 라우트)에 적용됐습니다.
**0.2.9**: **바로 다음 라우트 등록 1건에만** 붙습니다.

- 연속 `WITH()` 는 같은 라우트에 순서대로 쌓입니다.
- `CRUD()` / 확장 메서드 앞의 `WITH()` 는 그 호출이 만드는 모든 라우트에 붙습니다.
- `STATIC` / `MIDDLE_PROXY_ROUTE` 앞의 `WITH()` 는 뒤 라우트로 흘러가는(fall-through) 요청에도 적용됩니다(fail closed).
- `build()` 시점에 소비되지 않은 `WITH()` 가 남아 있으면 던집니다.

**fail closed 가드**: `WITH('auth').GET(a).POST(b)` 처럼 0.2.8 의 파일 전체 의미로 쓴 파일은 업데이트 후 `b` 가 조용히 열리게 됩니다. 이를 막기 위해, 보호된 라우트 **뒤에** 보호 없는 라우트가 있으면 `build()` 가 거부합니다(`NOTFOUND` / `STATIC` 이 보호된 라우트 뒤에 오는 경우 포함). 이 오류는 route 로드 실패이므로 **부팅이 거부**됩니다.

```
[kusto] WITH() 로 보호된 라우트 뒤에 WITH() 없는 라우트가 등록되었습니다: POST /, DELETE /:id.
v0.2.9 부터 WITH() 는 바로 다음 라우트 등록 1건에만 적용됩니다(이전에는 파일 전체).
파일 전체를 보호하려던 것이라면 USE()/MIDDLEWARE() 또는 디렉터리 middleware.ts 로 옮기세요.
라우트 단위 적용이 의도라면 new ExpressRouter({ withScope: 'route' }) 로 명시하세요.
```

해결 방법 두 가지:

```typescript
// (a) 파일 전체 보호가 의도였다면: USE() 로 파일 맨 위에서, 또는 폴더의 middleware.ts 로
router.USE(injected.auth.requireLogin); // 이후 등록되는 모든 라우트에 적용
router.GET(list).POST(create);

// (b) 라우트 단위가 의도였다면: 명시적으로 선언해 가드를 끈다
const router = new ExpressRouter({ withScope: 'route' });
router.WITH('auth').GET(list); // 이 GET 만 보호
router.POST(create);            // 의도적으로 공개
```

첫 보호 라우트 **앞**의 무보호 라우트, `USE()` / `MIDDLEWARE()` / `USE_HANDLER()` 는 가드 대상이 아닙니다. `CRUD()` / 확장 호출은 1건으로 셉니다.

**`WITH()` 와 라우트 사이의 `USE()` / `MIDDLEWARE()` / `USE_HANDLER()` 는 거부됩니다.** `WITH('auth').MIDDLEWARE(loadX).GET(h)` 는 `loadX` 가 라우터 수준에 먼저 등록되어 `auth` 보다 먼저 돌기 때문에, 0.2.9 에서는 그 호출 시점에 `[kusto] WITH() 와 그 라우트 사이에 MIDDLEWARE() 를 호출했습니다 ...` 로 던집니다(라우트 로드 실패 → 부팅 거부). `USE()`/`MIDDLEWARE()` 를 `WITH()` 앞으로 옮기거나 그 미들웨어를 `WITH()` 로 거세요.

**async `WITH()` 미들웨어**: `WITH()` 로 건 일반 Express 미들웨어가 promise 를 돌려주고 거절하면 이제 전역 에러 핸들러로 넘어갑니다(`HttpRejection` 은 그 상태로, 그 밖의 오류는 500). 이전에는 unhandled rejection 이 되고 요청이 응답 없이 매달렸습니다.

## 3. 클라이언트 IP: 기본 불신

`CF-Connecting-IP` / `True-Client-IP` / `X-Real-IP` / `X-Forwarded-For` 체인은 **더 이상 기본으로 읽지 않습니다**(요청자가 위조할 수 있음). `req.ip` 는 다음 순서로 정해지며 세 후보 모두 `net.isIP` 를 통과한 값만 씁니다.

1. `TRUSTED_CLIENT_IP_HEADER` 로 명시한 헤더
2. Express `trust proxy` 가 계산한 값
3. 소켓 주소

**고르는 법**: 프록시가 하나이고 XFF 를 덧붙인다면 `TRUST_PROXY=true` 로 충분합니다. **프록시가 둘 이상**(예: CDN → 플랫폼 엣지 → 앱)이면 `TRUSTED_CLIENT_IP_HEADER` 를 설정하세요. 반드시 **가장 가까운 프록시가 매 요청 덮어쓰는 헤더**를 고르세요 — 프록시가 그대로 통과시키는 헤더를 고르면, 프록시를 우회한 요청이 값을 마음대로 고를 수 있습니다.

```
TRUSTED_CLIENT_IP_HEADER=x-real-ip
```

그 밖의 변경:

- 진입점 `src/index.ts` 의 trust proxy 는 이제 `TRUST_PROXY` 를 따릅니다(**`TRUST_PROXY=false` 가 아니면 켜짐**). 프록시 없이 외부에 직접 노출되는 호스트는 `TRUST_PROXY=false` 로 두세요.
- `TRUST_PROXY` 가 **미설정(또는 빈 값)** 인데 trust proxy 가 켜진 채 부팅하면 경고가 한 번 남습니다: `TRUST_PROXY is not set; trusting one proxy hop for req.ip. ...` — 프록시 뒤라면 `TRUST_PROXY=true`, 직접 노출이라면 `TRUST_PROXY=false` 로 명시하면 사라집니다(동작은 그대로 켜짐).
- `/api/schema` 의 로컬 전용 게이트는 `req.ip` 가 아니라 **소켓 주소**를 봅니다.
- 위상 확인용으로, 프록시 헤더를 실은 처음 5개 요청의 모양(주소는 제외)이 `client-ip topology sample` 로 로그에 남습니다.

## 4. 운영 에러 본문 축소와 `/healthz`

`NODE_ENV=production` 에서:

- **5xx** 와 라이브러리가 낸 4xx(예: body-parser JSON 오류)의 본문은 고정 문장/상태 텍스트로 **가려집니다**. DB·ORM 문장, `errorType`, 매핑된 `errorCode`, Prisma meta, 실행 환경, 패키지 이름·버전은 나가지 않습니다. 원인은 같은 `errorId` 로 서버 로그에 남습니다.
- CRUD 엔진이 직접 지은 4xx(`CrudClientError`)와 `HttpRejection` 은 **문장을 유지**합니다.
- 개발자가 `statusCode` 를 단 일반 `Error` 를 던지면 운영에서는 **가려집니다** → 의도한 거절은 `HttpRejection`([7](#7-httprejection)) 을 쓰세요.
- `status` 가 400–599 정수가 아닌 오류는 **500** 으로 답합니다.
- `/healthz` 는 운영에서 `{ status, ready }` 만 돌려주고(prisma 상세 없음), 항상 `Cache-Control: no-store` 입니다.
- 판별은 **실패 시 닫힘**입니다: 내부 문장·`details`·`/healthz` 의 prisma 상세는 `NODE_ENV=development` 일 때만 보이고, `staging`·`test`·미설정 등 그 밖의 값은 모두 운영처럼 가립니다(`*_VALIDATED` 의 5xx 문장, `sendError` 의 `details` 포함).
- 요청 로그는 응답 뒤 **한 줄**입니다: `[GET] i[ip] /x 200 12ms`(클라이언트가 끊으면 `aborted:`, 0.2.11 부터는 `aborted` 또는 헤더를 보낸 뒤면 `aborted:<상태>`).

## 5. 라우트 파일 실패는 부팅 거부

`route.ts` 또는 폴더 `middleware.ts` 가 로드/등록 중 던지면 — Express 4 경로 문법(`'/:id?'`, `'*'`, `'(re)'`)이 path-to-regexp v8 에 거부되는 경우와 위 `WITH()` 가드 포함 — **실패한 파일을 모두 모아** `BootFailure`(stage `'route'`)로 던지고, 프로세스는 `BOOT REFUSED` 를 출력하며 exit 1 합니다(`listen` 하지 않음). 예전에는 route.ts 는 조용히 404, 가드 `middleware.ts` 는 가드 없이 열렸습니다.

- **dev**: 라우트 파일 오타는 다음 저장(재시작)까지 프로세스를 종료시킵니다.
- **build 모드**: 번들이 minify 되어 실패 대상이 `@core/tmp/routes-map` 으로 표시되지만 원인 메시지는 그대로입니다.

## 6. 새 환경변수와 종료 처리

| 변수 | 기본 | 설명 |
|------|------|------|
| `KEEP_ALIVE_TIMEOUT_MS` | `65000` | 프록시 idle timeout(보통 60초)보다 길게 |
| `HEADERS_TIMEOUT_MS` | keepAlive + 5000 | `KEEP_ALIVE_TIMEOUT_MS` 보다 커야 함 |
| `SHUTDOWN_DRAIN_MS` | `25000` | `drain()` 유예. 플랫폼의 SIGTERM→SIGKILL 창보다 짧게 |
| `TRUSTED_CLIENT_IP_HEADER` | (비움) | [3](#3-클라이언트-ip-기본-불신) |

`KEEP_ALIVE_TIMEOUT_MS` / `HEADERS_TIMEOUT_MS` / `SHUTDOWN_DRAIN_MS` 는 **0 이상의 정수**만 받습니다. 빈 값·소수·음수·숫자 아님은 기본값으로 대체됩니다(예전에는 `''` 가 0, 오타가 `NaN` 으로 서버에 들어갔습니다).

`Application.drain(graceMs?)` 는 새 연결을 받지 않고 진행 중 응답을 기다린 뒤 유예 초과 시 연결을 끊으며, DB 는 건드리지 않습니다. 진입점은 SIGTERM 처리기를 **설치하지 않으므로** 필요하면 직접 연결하세요. (0.7.0 부터는 아래 대신 [`app.shutdown()`](./01-core-architecture.md#서버-수명-keep-alive-와-종료-드레인)을 쓰세요.)

```typescript
process.on('SIGTERM', async () => {
    await app.drain(); // 진행 중 응답 대기 (유예: SHUTDOWN_DRAIN_MS)
    await app.stop();  // DB 연결 정리
    process.exit(0);
});
```

`stop()` 은 서버가 이미 닫혀 있어도(위처럼 `drain()` 뒤) **항상 Prisma 연결을 끊습니다**.

## 7. `HttpRejection`

핸들러에서 의도된 거절을 던지면 `*_VALIDATED` 라우트와 동사 라우트가 같은 본문(`{ success:false, error:{ message, code, ...details }, timestamp }`)으로 답하며, 운영에서도 문장이 유지됩니다.

```typescript
import { HttpRejection } from '@core';

throw new HttpRejection(409, 'DUPLICATE_NAME', '이미 사용 중인 이름입니다.', { field: 'name' });
```

- 상태가 4xx/5xx 가 아니면 **생성 시 `TypeError`** 입니다.
- `*_VALIDATED` 에서 구현 스캔을 끄려면 `ResponseConfig.__skipImplementationCheck: [404]`.
- **`RequestHandler.sendError` 시그니처 변경**: `sendError(res, status, message, code?, details?)` — 4번째 인자가 `details` 에서 기계가 읽는 **문자열 `code`** 로 바뀌었고 `details` 는 5번째로 밀렸습니다. 0.2.8 식 `sendError(res, 500, '...', err)` 호출은 호환을 위해 **문자열이 아닌 4번째 인자를 예전처럼 `details` 로 취급**합니다(`code` 없음). `details` 는 `NODE_ENV=development` 에서만 실립니다(staging·test·미설정 포함 그 밖에서는 빠짐). 새 코드는 `sendError(res, 400, '...', 'MY_CODE', details)` 로 쓰세요.

## 8. 의존성: 직접 올려야 합니다

`kusto update` 는 `src/core/` 만 갱신하고 **소비 프로젝트의 `package.json` 을 수정하지 않습니다.** 아래를 직접 올리세요(해당 시 `@expressjs-kusto/react` 포함).

```bash
npm install express@^5.3.0 body-parser@^2.4.0 multer@^2.5.0
npm install -D @types/express@^5.0.6 @types/multer@^2.0.0
# React 확장을 쓰는 경우
npm install @expressjs-kusto/react@^0.9.0 react-router-dom@^7.18.8
```

> **multer 는 `^2.5.0` 이상으로 올리세요.** 2.5.0 미만에는 `*_FILE` 업로드 경로에서 터지는 DoS 취약점이 여러 건 있습니다(조작된 필드 이름·배열 인덱스, 중단된 업로드의 파일 디스크립터 누수·고아 디스크 쓰기, 요청 종료 뒤 대기하는 비동기 `fileFilter`). 범위가 `^2.0.1` 이어도 lockfile 이 낮은 버전에 고정돼 있으면 그대로 남으므로, 위 명령으로 명시적으로 올리세요(0.2.10 에서 정정).

그 밖의 변경:

- **module-alias**: 각 진입점이 `registerModuleAliases(projectRoot)` 로 기준 경로를 명시합니다(워크스페이스 호이스팅 대응). `tsconfig.json` 의 `typeRoots` 고정은 제거되었습니다.
- **`npm run typecheck:core-strict`** (**프레임워크 저장소 전용**): `exactOptionalPropertyTypes` / `noUncheckedIndexedAccess` 를 켠 상태에서도 core 가 통과하는지 검사합니다. `kusto update` 는 `package.json` 스크립트와 `tsconfig.*` 를 배포하지 않으므로 소비 프로젝트에는 이 스크립트·`tsconfig.core-strict.json` 이 없습니다 — 소비 프로젝트가 할 일은 없고, 자기 tsconfig 에 이 플래그들을 켜도 core 가 컴파일된다는 보장만 받습니다.
